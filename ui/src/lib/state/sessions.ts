// Starting conversations and the actions a conversation view can take.
import { toast } from "svelte-sonner";
import { proxies } from "./proxies.svelte";
import { call, channel, inTauri } from "$lib/ipc";
import type { Attachment, Block, ConvEvent, FileDiff, Item, Provider, QueuedMessage } from "$lib/types";
import { loadNewConv } from "./newconv";
import { Conversation, conversations } from "./conversations.svelte";
import { layout, uid } from "./layout.svelte";
import { basename } from "$lib/format";
import { history } from "./history.svelte";
import { notifyPermission, notifyTurnDone, updateBadge, visible } from "./notify";
import { ui } from "./ui.svelte";
import { triage } from "./triage.svelte";
import { prefs } from "./prefs.svelte";
import { usage } from "./usage.svelte";

export interface StartSpec {
	provider: Provider;
	account: string;
	cwd: string;
	model?: string;
	effort?: string;
	permissionMode?: string;
	/** Resume an existing session/thread. */
	resume?: string;
	fork?: boolean;
	skipHistory?: boolean;
	title?: string;
	/** Claude: resume only up to this message (rewind). */
	resumeAt?: string;
	/** Claude: run the session as this agent. */
	agent?: string;
	/** Saved proxy id, "none", or undefined for the defaults (Settings → Network). */
	proxy?: string;
}

export function permissionModes(p: Provider): { value: string; label: string }[] {
	return p === "claude"
		? [
				{ value: "default", label: "Ask before acting" },
				{ value: "acceptEdits", label: "Accept edits" },
				{ value: "plan", label: "Plan only" },
				{ value: "auto", label: "Auto" },
				{ value: "bypassPermissions", label: "Bypass permissions" },
			]
		: [
				{ value: "untrusted", label: "Ask for untrusted" },
				{ value: "on-request", label: "Ask when needed" },
				{ value: "full", label: "Full access" },
				{ value: "read-only", label: "Read only" },
			];
}

/** Text of rendered blocks, keeping line breaks (for copying and quoting). */
export function blocksText(blocks: Block[]): string {
	const div = document.createElement("div");
	return blocks
		.map((b) => {
			div.innerHTML = b.html;
			return (div.textContent ?? "").trim();
		})
		.filter(Boolean)
		.join("\n\n");
}

function lastUserText(conv: Conversation): string {
	for (let i = conv.items.length - 1; i >= 0; i--) {
		const it = conv.items[i];
		if (it.kind === "user") return blocksText(it.blocks);
	}
	return "";
}

let errorShown = new Set<string>();
/** Show an error once as a toast (global rule: errors once, friendly). */
export function showError(context: string, err: unknown) {
	const msg = err instanceof Error ? err.message : String(err);
	const key = context + msg;
	if (errorShown.has(key)) return;
	errorShown.add(key);
	setTimeout(() => errorShown.delete(key), 5000);
	toast.error(context, { description: msg });
}

const specs = new Map<string, StartSpec>();

// Conversation tabs survive a restart: each one's start spec, title and
// session id are saved, so it can reattach to the host or resume.
const SAVED_KEY = "glaude.convs.v1";
interface SavedConv {
	spec: StartSpec;
	title: string;
	sessionId?: string;
	sideOf?: string | null;
	reviewOf?: string | null;
}

function loadSaved(): Record<string, SavedConv> {
	try {
		return JSON.parse(localStorage.getItem(SAVED_KEY) ?? "{}") as Record<string, SavedConv>;
	} catch {
		return {};
	}
}

function saveConv(conv: Conversation) {
	const spec = specs.get(conv.id);
	if (!spec) return;
	const all = loadSaved();
	const { title: _t, resumeAt: _r, fork: _f, skipHistory: _s, ...base } = spec;
	all[conv.id] = {
		spec: base,
		title: conv.title,
		sessionId: conv.session.sessionId ?? spec.resume,
		sideOf: conv.sideOf,
		reviewOf: conv.reviewOf,
	};
	localStorage.setItem(SAVED_KEY, JSON.stringify(all));
}

function forgetConv(id: string) {
	const all = loadSaved();
	if (!(id in all)) return;
	delete all[id];
	localStorage.setItem(SAVED_KEY, JSON.stringify(all));
}

/** Bring back the conversation tabs of the last run: attach to the ones the
 *  host still runs (they may have kept working), and resume the others from
 *  their transcript when they are shown. */
export async function restoreConversations() {
	const saved = loadSaved();
	const tabs = Object.values(layout.tabs).filter((t) => t.kind === "conversation" && t.ref);
	let live = new Set<string>();
	try {
		const list = await call<{ convId: string }[]>("host_list");
		live = new Set(list.map((l) => l.convId));
	} catch {
		/* the host starts with the first conversation */
	}
	for (const tab of tabs) {
		const id = tab.ref as string;
		const s = saved[id];
		if (!s || conversations.get(id)) continue;
		const conv = conversations.add({
			id,
			provider: s.spec.provider,
			account: s.spec.account,
			cwd: s.spec.cwd,
			title: s.title,
			sessionId: s.sessionId,
		});
		specs.set(id, s.spec);
		conv.proxy = s.spec.proxy;
		void proxies.ready().then(() => (conv.proxyActive = proxies.resolve(s.spec, s.spec.proxy).id));
		conv.sideOf = s.sideOf ?? null;
		conv.reviewOf = s.reviewOf ?? null;
		if (live.has(id)) void attach(conv);
		else conv.needsHistory = !!s.sessionId;
	}
	// Drop saved conversations whose tab is gone.
	const open = new Set(tabs.map((t) => t.ref));
	const kept = Object.fromEntries(Object.entries(saved).filter(([id]) => open.has(id)));
	localStorage.setItem(SAVED_KEY, JSON.stringify(kept));
}

async function attach(conv: Conversation) {
	conv.loading = true;
	try {
		const ch = await channel<ConvEvent[]>((batch) => onBatch(conv, batch));
		await call("conv_attach", { convId: conv.id, onEvent: ch.raw });
		conv.alive = true;
	} catch {
		conv.loading = false;
		conv.needsHistory = !!conv.session.sessionId;
	}
}

/** A restored tab is shown: load its history (this resumes the session). */
export async function loadHistory(conv: Conversation) {
	if (!conv.needsHistory) return;
	conv.needsHistory = false;
	const prev = specs.get(conv.id);
	const sid = conv.session.sessionId;
	if (!prev || !sid) return;
	conv.loading = true;
	await connect(conv, { ...prev, resume: sid, fork: false, skipHistory: false });
}

/** The host went away (crash, update): everything restarts on demand. */
export function hostLost() {
	let any = false;
	for (const conv of Object.values(conversations.byId)) {
		if (conv.alive) any = true;
		conv.alive = false;
		conv.turn = "idle";
	}
	if (any) toast.warning("The agent host stopped", { description: "Conversations restart when you send a message." });
}

function onBatch(conv: Conversation, batch: ConvEvent[]) {
	for (const ev of batch) {
		const prevSid = conv.session.sessionId;
		conv.apply(ev, false);
		if (ev.type === "session" && ev.info.sessionId && ev.info.sessionId !== prevSid) saveConv(conv);
		if (ev.type === "notice") {
			if (ev.level === "error") showError(conv.provider === "claude" ? "Claude stopped" : "Codex stopped", ev.text);
			else if (ev.level === "warning") toast.warning(ev.text);
			else toast(ev.text);
		} else if (ev.type === "turnDone") {
			conv.commit();
			// A usage limit shows as a banner with "Resume at reset" instead.
			if (ev.error && !/usage limit|limit reached|rate limit/i.test(ev.error)) showError("The turn ended with an error", ev.error);
			history.refreshSoon();
			if (conv.lastStat) usage.record(conv, conv.lastStat);
			if (!visible(conv)) conv.markUnread(true);
			notifyTurnDone(conv, ev.error);
		} else if (ev.type === "item" && ev.item.kind === "permission" && ev.item.status === "pending") {
			notifyPermission(conv, ev.item.tool === "ExitPlanMode" ? "plan" : ev.item.tool);
		} else if (ev.type === "item" && ev.item.kind === "question" && ev.item.status === "pending") {
			notifyPermission(conv, "question");
		}
	}
	conv.commit();
	if (conv.loading && batch.some((e) => e.type === "reset" || e.type === "session")) conv.loading = false;
}

async function connect(conv: Conversation, spec: StartSpec): Promise<boolean> {
	specs.set(conv.id, spec);
	await proxies.ready();
	const net = proxies.resolve(spec, spec.proxy);
	conv.proxy = spec.proxy;
	conv.proxyActive = net.id;
	try {
		const ch = await channel<ConvEvent[]>((batch) => onBatch(conv, batch));
		await call("conv_start", { convId: conv.id, spec: { ...spec, proxy: net.id ?? "none" }, onEvent: ch.raw });
		conv.alive = true;
		saveConv(conv);
		return true;
	} catch (e) {
		conv.loading = false;
		showError(`Could not start ${spec.provider === "claude" ? "Claude" : "Codex"}`, e);
		return false;
	}
}

export async function startConversation(spec: StartSpec, paneId?: string): Promise<Conversation | null> {
	const id = uid("conv");
	const title = spec.title ?? basename(spec.cwd) ?? "Conversation";
	const conv = conversations.add({
		id,
		provider: spec.provider,
		account: spec.account,
		cwd: spec.cwd,
		title,
		sessionId: spec.resume,
	});
	conv.loading = !!spec.resume;
	layout.openTab({ kind: "conversation", title, ref: id }, paneId);
	return (await connect(conv, spec)) ? conv : null;
}

let reaper: ReturnType<typeof setInterval> | null = null;

/** Stop agent processes idle for a while (Settings → Background); the next message resumes the
 *  same session (ensureAlive). Keeps memory flat with many open tabs. */
export function startIdleReaper() {
	if (reaper) return;
	reaper = setInterval(() => {
		const now = Date.now();
		const onScreen = new Set(layout.leaves().map((l) => (l.active ? layout.tabs[l.active]?.ref : undefined)));
		for (const conv of Object.values(conversations.byId)) {
			if (onScreen.has(conv.id)) conv.lastSeen = now;
			if (conv.running || conv.pendingPermissions > 0 || conv.runningTasks.length > 0) continue;
			// Settings → Background: minutes before an idle agent stops (0 = never).
			const idle = prefs.idleMinutes * 60_000;
			if (prefs.idleMinutes <= 0 || now - conv.lastActivity < idle) continue;
			if (conv.alive) {
				conv.alive = false;
				call("conv_close", { convId: conv.id }).catch(() => {});
			}
			// Stopped and out of sight too: drop the items from memory; the
			// transcript has them when the tab is shown again.
			else if (conv.items.length && conv.session.sessionId && specs.has(conv.id) && !onScreen.has(conv.id) && now - conv.lastSeen >= idle && !conv.loading) conv.unload();
		}
	}, 60_000);
}

/** Focus the tab of a past session if it is open, otherwise resume it. */
export function openSession(s: { provider: Provider; id: string; cwd: string; title?: string; account?: string }, paneId?: string) {
	triage.visit(`${s.provider}:${s.id}`);
	const open = Object.values(conversations.byId).find((c) => c.session.sessionId === s.id);
	if (open) {
		const tab = Object.values(layout.tabs).find((t) => t.ref === open.id);
		if (tab) return layout.activate(tab.id);
	}
	void startConversation({ provider: s.provider, account: s.account ?? "default", cwd: s.cwd, resume: s.id, title: s.title }, paneId);
}

/** Open a past session beside the focused pane (moving its tab there if it is open). */
export function openSessionSplit(s: { provider: Provider; id: string; cwd: string; title?: string; account?: string }, edge: "right" | "bottom") {
	const open = Object.values(conversations.byId).find((c) => c.session.sessionId === s.id);
	const tab = open && Object.values(layout.tabs).find((t) => t.ref === open.id);
	if (tab) {
		const leaf = layout.leafOfTab(tab.id);
		if (leaf && leaf.tabs.length > 1) layout.splitWith(leaf.id, edge, tab.id);
		else layout.activate(tab.id);
		return;
	}
	openSession(s, layout.splitNew(layout.focusedLeaf.id, edge) ?? undefined);
}

/** A past session in the CLI's own terminal UI. */
export function resumeInTerminal(s: { provider: Provider; id: string; cwd: string; title?: string; account?: string }) {
	const open = Object.values(conversations.byId).find((c) => c.session.sessionId === s.id);
	if (open) return openInTerminal(open);
	const tool = s.provider === "claude" ? "claude" : "codex";
	ui.openTerminal({ cwd: s.cwd, run: { provider: s.provider, account: s.account ?? "default", resume: s.id } }, `${tool} · ${s.title || "session"}`);
}

/** Restart an ended process, resuming the same session. */
async function ensureAlive(conv: Conversation): Promise<boolean> {
	if (conv.alive) return true;
	const prev = specs.get(conv.id);
	const sid = conv.session.sessionId;
	if (!prev) return false;
	return connect(conv, {
		...prev,
		resume: sid ?? prev.resume,
		fork: false,
		skipHistory: true,
		model: conv.session.model ?? prev.model,
		permissionMode: conv.session.permissionMode ?? prev.permissionMode,
	});
}

type Perm = Extract<Item, { kind: "permission" }>;

export interface HookRun {
	name: string;
	event: string;
	outcome: string;
	exitCode?: number;
	output: string;
	at: number;
}

/** Hand a conversation to the CLI's own TUI in a terminal tab. The
 *  structured process stops first so both never write the same session;
 *  sending from the chat tab later resumes it again. */
export async function openInTerminal(conv: Conversation) {
	const sid = conv.session.sessionId;
	if (!sid) {
		showError("Nothing to open yet", "Send a message first so the session exists.");
		return;
	}
	if (conv.running) {
		showError("The agent is still working", "Stop the turn or wait for it to finish, then open it in the terminal.");
		return;
	}
	try {
		await call("conv_close", { convId: conv.id });
	} catch {
		/* already stopped */
	}
	conv.alive = false;
	const tool = conv.provider === "claude" ? "claude" : "codex";
	ui.openTerminal(
		{ cwd: conv.cwd, run: { provider: conv.provider, account: conv.account, resume: sid }, proxy: conv.proxyActive ?? "none" },
		`${tool} · ${conv.title || "session"}`,
	);
}

/** Open http(s)/mailto links from rendered messages in the system browser. */
export async function openLink(href: string) {
	if (!/^(https?:|mailto:)/i.test(href)) return;
	if (inTauri) {
		const { openUrl } = await import("@tauri-apps/plugin-opener");
		await openUrl(href).catch((e) => showError("Could not open the link", e));
	} else window.open(href, "_blank", "noopener");
}

export const convActions = {
	/** Use another proxy (id, "none", or undefined for the defaults). A
	 *  running process restarts on the same session to pick it up. */
	async setProxy(conv: Conversation, choice: string | undefined) {
		const spec = specs.get(conv.id);
		if (!spec) return;
		if (conv.running) {
			showError("The agent is still working", "Stop the turn or wait for it to finish, then change the proxy.");
			return;
		}
		const next: StartSpec = { ...spec, proxy: choice };
		specs.set(conv.id, next);
		conv.proxy = choice;
		saveConv(conv);
		const target = proxies.resolve(next, choice).id;
		if (target === conv.proxyActive) return;
		if (!conv.alive) {
			conv.proxyActive = target;
			return;
		}
		try {
			await call("conv_close", { convId: conv.id });
		} catch {
			/* already stopped */
		}
		conv.alive = false;
		if (await ensureAlive(conv)) toast(target ? `Now using ${proxies.byId(target)?.name}` : "Now connecting directly", { description: "The session continues where it was." });
	},
	async send(conv: Conversation, text: string, attachments: Attachment[]) {
		conv.lastActivity = Date.now();
		const btw = /^\/btw(?:\s+([\s\S]*))?$/.exec(text.trim());
		if (btw) return convActions.sideChat(conv, btw[1]?.trim() || undefined);
		try {
			if (!(await ensureAlive(conv))) return;
			// The first message names the conversation (reviews keep their name).
			if (!conv.reviewOf && conv.items.every((i) => i.kind !== "user") && text) {
				const title = text.replace(/\s+/g, " ").slice(0, 48);
				const tab = Object.values(layout.tabs).find((t) => t.ref === conv.id);
				if (tab) layout.rename(tab.id, title);
				conv.title = title;
				saveConv(conv);
			}
			await call("conv_send", { convId: conv.id, text, attachments });
		} catch (e) {
			showError("Message not sent", e);
		}
	},
	/** Send into the running turn now (Codex steers; Claude takes it mid-turn). */
	async steer(conv: Conversation, text: string, attachments: Attachment[]) {
		conv.lastActivity = Date.now();
		try {
			if (!(await ensureAlive(conv))) return;
			await call("conv_send", { convId: conv.id, text, attachments, steer: true });
		} catch (e) {
			showError("Message not sent", e);
		}
	},
	/** Replace the queue of messages sent when the turn ends. */
	async setQueue(conv: Conversation, items: QueuedMessage[]) {
		const before = conv.queue;
		conv.queue = items;
		try {
			if (!(await ensureAlive(conv))) throw new Error("The conversation is not running");
			await call("conv_queue", { convId: conv.id, items });
		} catch (e) {
			conv.queue = before;
			showError("Could not update the queue", e);
		}
	},
	async enqueue(conv: Conversation, text: string, attachments: Attachment[]) {
		await convActions.setQueue(conv, [...conv.queue, { id: uid("q"), text, attachments }]);
	},
	/** A side chat: a fork of the conversation so far, in a pane beside it.
	 *  It starts empty but the agent knows everything said up to now. */
	async sideChat(conv: Conversation, question?: string) {
		const prev = specs.get(conv.id);
		const sid = conv.session.sessionId;
		if (!prev || !sid) {
			toast("Send a message first", { description: "A side chat starts from the conversation so far." });
			return;
		}
		const tab = Object.values(layout.tabs).find((t) => t.kind === "conversation" && t.ref === conv.id);
		const leaf = tab ? layout.leafOfTab(tab.id) : null;
		const pane = (leaf && layout.splitNew(leaf.id, "right")) || undefined;
		const side = await startConversation(
			{
				provider: prev.provider,
				account: prev.account,
				cwd: prev.cwd,
				model: conv.session.model ?? prev.model,
				effort: prev.effort,
				permissionMode: conv.session.permissionMode ?? prev.permissionMode,
				resume: sid,
				fork: true,
				skipHistory: true,
				title: question ? `btw: ${question.replace(/\s+/g, " ").slice(0, 40)}` : `Side chat · ${conv.title}`,
			},
			pane,
		);
		if (!side) return;
		side.sideOf = conv.id;
		saveConv(side);
		if (question) await convActions.send(side, question, []);
	},
	/** Run a turn again: Claude goes back to before the prompt and sends it
	 *  again; Codex sends the prompt again. */
	async retry(conv: Conversation, user: Extract<Item, { kind: "user" }>) {
		const text = blocksText(user.blocks);
		if (!text && !user.attachments.length) return;
		if (conv.provider === "claude" && conv.session.sessionId) {
			const ok = await convActions.rewindConversation(conv, user.id, text);
			if (!ok) return;
			conv.draft = null;
		}
		await convActions.send(conv, text, user.attachments);
	},
	/** A new conversation that continues from the end of a turn, beside this
	 *  one. `nextUserId` is the prompt after that turn (none: the last turn). */
	async forkAt(conv: Conversation, anchorId: string, nextUserId: string | null) {
		if (!nextUserId) return convActions.sideChat(conv);
		const prev = specs.get(conv.id);
		const sid = conv.session.sessionId;
		if (!prev || !sid || conv.provider !== "claude") {
			toast("Only the latest turn can be forked here");
			return;
		}
		try {
			const target = await call<string | null>("claude_rewind_target", {
				account: conv.account,
				cwd: conv.cwd,
				sessionId: sid,
				userUuid: nextUserId,
			});
			if (!target) throw new Error("This point of the conversation was not found in its transcript.");
			const tab = Object.values(layout.tabs).find((t) => t.kind === "conversation" && t.ref === conv.id);
			const leaf = tab ? layout.leafOfTab(tab.id) : null;
			const pane = (leaf && layout.splitNew(leaf.id, "right")) || undefined;
			const fork = await startConversation(
				{
					...prev,
					resume: sid,
					resumeAt: target,
					fork: true,
					skipHistory: true,
					model: conv.session.model ?? prev.model,
					permissionMode: conv.session.permissionMode ?? prev.permissionMode,
					title: `Fork · ${conv.title}`,
				},
				pane,
			);
			if (!fork) return;
			const at = conv.items.findIndex((i) => i.id === anchorId);
			fork.apply({ type: "reset", items: conv.items.slice(0, at + 1) });
		} catch (e) {
			showError("Could not fork the conversation", e);
		}
	},
	/** Ask the other tool (Codex for Claude, Claude for Codex) to review the
	 *  uncommitted changes, read-only, in a pane beside this conversation. */
	async crossReview(conv: Conversation, files?: string[]) {
		const other: Provider = conv.provider === "claude" ? "codex" : "claude";
		const name = (p: Provider) => (p === "claude" ? "Claude Code" : "Codex");
		let diff = "";
		try {
			const all = await call<FileDiff[]>("git_diff", { cwd: conv.cwd, source: "uncommitted" });
			const picked = files?.length ? all.filter((d) => files.some((f) => d.path === f || d.path.endsWith(`/${f}`) || f.endsWith(`/${d.path}`))) : all;
			diff = (picked.length ? picked : all).map((d) => d.diff).join("\n");
		} catch {
			/* not a git repository: the reviewer looks at the files itself */
		}
		if (!diff.trim() && !files?.length) {
			toast("Nothing to review", { description: "There are no uncommitted changes in this folder." });
			return;
		}
		const MAX = 60_000;
		const task = lastUserText(conv);
		const prompt = [
			`Review the changes another coding agent (${name(conv.provider)}) just made in this repository. Do not modify any files.`,
			task ? `\nThe task it was given:\n"""\n${task.slice(0, 4000)}\n"""` : "",
			diff.trim()
				? `\nThe uncommitted changes${diff.length > MAX ? " (cut short; run `git diff` for the rest)" : ""}:\n\n\`\`\`diff\n${diff.slice(0, MAX)}\n\`\`\``
				: `\nFiles it changed: ${files?.join(", ")}. Run \`git diff\` or read them.`,
			"\nReport concrete problems only, most severe first: bugs, missed requirements, broken edge cases, security issues and risky changes. For each one give the file and line, what goes wrong, and the fix. Say plainly if you found nothing important.",
		].join("\n");
		const defaults = loadNewConv();
		const tab = Object.values(layout.tabs).find((t) => t.kind === "conversation" && t.ref === conv.id);
		const leaf = tab ? layout.leafOfTab(tab.id) : null;
		const pane = (leaf && layout.splitNew(leaf.id, "right")) || undefined;
		const reviewer = await startConversation(
			{
				provider: other,
				account: defaults.account[other] || "default",
				cwd: conv.cwd,
				model: defaults.model[other] || undefined,
				permissionMode: other === "claude" ? "plan" : "read-only",
				title: `Review · ${conv.title}`,
			},
			pane,
		);
		if (!reviewer) return;
		reviewer.reviewOf = conv.id;
		saveConv(reviewer);
		await convActions.send(reviewer, prompt, []);
	},
	/** Put a review's findings into the reviewed conversation's composer. */
	sendReviewBack(reviewer: Conversation) {
		const origin = reviewer.reviewOf ? conversations.get(reviewer.reviewOf) : undefined;
		if (!origin) {
			toast("The reviewed conversation is closed");
			return;
		}
		const last = [...reviewer.items].reverse().find((i) => i.kind === "assistant" && !i.parent);
		if (!last || last.kind !== "assistant") {
			toast("No review yet");
			return;
		}
		const who = reviewer.provider === "claude" ? "Claude" : "Codex";
		origin.draft = `${who} reviewed your changes:\n\n${blocksText(last.blocks)}\n\nFix the findings you agree with. For any you skip, say why.`;
		const tab = Object.values(layout.tabs).find((t) => t.kind === "conversation" && t.ref === origin.id);
		if (tab) layout.activate(tab.id);
	},
	/** Put the side chat's last answer into its parent's message as a quote. */
	addToParent(side: Conversation) {
		const parent = side.sideOf ? conversations.get(side.sideOf) : undefined;
		if (!parent) {
			toast("The original conversation is closed");
			return;
		}
		const last = [...side.items].reverse().find((i) => i.kind === "assistant");
		if (!last || last.kind !== "assistant") {
			toast("No answer yet");
			return;
		}
		const div = document.createElement("div");
		parent.quote = last.blocks
			.map((b) => {
				div.innerHTML = b.html;
				return div.textContent ?? "";
			})
			.join("\n\n")
			.trim();
		const tab = Object.values(layout.tabs).find((t) => t.kind === "conversation" && t.ref === parent.id);
		if (tab) layout.activate(tab.id);
	},
	/** Continue at `at` (RFC 3339), or cancel with null. */
	async schedule(conv: Conversation, at: string | null) {
		try {
			if (!(await ensureAlive(conv))) throw new Error("The conversation is not running");
			await call("conv_schedule", { convId: conv.id, resumeAt: at });
		} catch (e) {
			showError("Could not schedule the resume", e);
		}
	},
	async interrupt(conv: Conversation) {
		try {
			await call("conv_interrupt", { convId: conv.id });
		} catch (e) {
			showError("Could not stop the turn", e);
		}
	},
	async decide(conv: Conversation, item: { requestId: string }, optionId: string, message?: string) {
		try {
			await call("conv_permission", { convId: conv.id, requestId: item.requestId, optionId, message: message ?? null });
			setTimeout(updateBadge, 100);
		} catch (e) {
			showError("Could not answer the permission request", e);
		}
	},
	async setMode(conv: Conversation, mode: string) {
		try {
			await call("conv_set_mode", { convId: conv.id, mode });
		} catch (e) {
			showError("Could not change the permission mode", e);
		}
	},
	async setModel(conv: Conversation, model: string) {
		try {
			await call("conv_set_model", { convId: conv.id, model });
		} catch (e) {
			showError("Could not change the model", e);
		}
	},
	async setEffort(conv: Conversation, effort: string) {
		try {
			await call("conv_set_effort", { convId: conv.id, effort });
		} catch (e) {
			showError("Could not change the effort", e);
		}
	},
	async pickFiles(): Promise<Attachment[]> {
		try {
			return await call<Attachment[]>("pick_files");
		} catch (e) {
			showError("Could not attach files", e);
			return [];
		}
	},
	async saveImage(blob: Blob, name: string): Promise<Attachment | null> {
		try {
			const buf = new Uint8Array(await blob.arrayBuffer());
			let bin = "";
			for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
			return await call<Attachment>("save_attachment", { name, mime: blob.type || "application/octet-stream", data: btoa(bin) });
		} catch (e) {
			showError("Could not attach the image", e);
			return null;
		}
	},
	async answerQuestion(conv: Conversation, item: Extract<Item, { kind: "question" }>, answers: Record<string, string>) {
		try {
			await call("conv_answer_question", { convId: conv.id, requestId: item.requestId, answers });
			setTimeout(updateBadge, 100);
		} catch (e) {
			showError("Could not send your answer", e);
		}
	},
	/** A control request to the running Claude process (panels, tasks, rewind). */
	async control<T = unknown>(conv: Conversation, request: Record<string, unknown>): Promise<T> {
		if (!(await ensureAlive(conv))) throw new Error("The conversation is not running");
		return call<T>("conv_control", { convId: conv.id, request });
	},
	async stopTask(conv: Conversation, taskId: string) {
		try {
			await convActions.control(conv, { subtype: "stop_task", task_id: taskId });
		} catch (e) {
			showError("Could not stop the task", e);
		}
	},
	/** Output of a background shell/monitor: live from the CLI, else its file. */
	async taskOutput(conv: Conversation, taskId: string, outputFile?: string): Promise<string> {
		if (conv.alive) {
			try {
				const r = await call<{ output: string }>("conv_control", {
					convId: conv.id,
					request: { subtype: "get_task_output", task_id: taskId },
				});
				return r.output ?? "";
			} catch {
				/* fall back to the file */
			}
		}
		if (outputFile) return call<string>("task_output_file", { path: outputFile });
		throw new Error("The output is no longer available");
	},
	/** Files Claude changed since a user message (dry run), or undo them. */
	async rewindFiles(conv: Conversation, userId: string, dryRun: boolean) {
		return convActions.control<{ canRewind: boolean; error?: string; filesChanged?: string[]; insertions?: number; deletions?: number }>(
			conv,
			{ subtype: "rewind_files", user_message_id: userId, dry_run: dryRun },
		);
	},
	/** Restart the conversation from just before a user message, as a fork.
	 *  The message goes back into the composer. */
	async rewindConversation(conv: Conversation, userId: string, text: string) {
		const prev = specs.get(conv.id);
		const sid = conv.session.sessionId;
		if (!prev || !sid) {
			showError("Can't rewind yet", "The session has not started.");
			return false;
		}
		try {
			const target = await call<string | null>("claude_rewind_target", {
				account: conv.account,
				cwd: conv.cwd,
				sessionId: sid,
				userUuid: userId,
			});
			try {
				await call("conv_close", { convId: conv.id });
			} catch {
				/* already stopped */
			}
			conv.alive = false;
			conv.truncateBefore(userId);
			conv.tasks = {};
			const ok = await connect(conv, {
				...prev,
				resume: target ? sid : undefined,
				resumeAt: target ?? undefined,
				fork: !!target,
				skipHistory: true,
				model: conv.session.model ?? prev.model,
				permissionMode: conv.session.permissionMode ?? prev.permissionMode,
			});
			if (!target) conv.session = { ...conv.session, sessionId: undefined };
			conv.draft = text;
			return ok;
		} catch (e) {
			showError("Could not rewind the conversation", e);
			return false;
		}
	},
	async hookRuns(conv: Conversation): Promise<HookRun[]> {
		if (!conv.alive) return [];
		return call<HookRun[]>("conv_hook_runs", { convId: conv.id });
	},
	async close(convId: string) {
		specs.delete(convId);
		forgetConv(convId);
		try {
			await call("conv_close", { convId });
		} catch {
			/* process already gone */
		}
		conversations.remove(convId);
	},
};
