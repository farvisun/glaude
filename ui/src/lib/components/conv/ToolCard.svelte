<script lang="ts">
	import type { Item, TaskInfo } from "$lib/types";
	import TaskStatus from "./TaskStatus.svelte";
	import DiffView from "./DiffView.svelte";
	import ChevronRight from "@lucide/svelte/icons/chevron-right";
	import FileText from "@lucide/svelte/icons/file-text";
	import FilePen from "@lucide/svelte/icons/file-pen";
	import FilePlus from "@lucide/svelte/icons/file-plus";
	import Terminal from "@lucide/svelte/icons/terminal";
	import Search from "@lucide/svelte/icons/search";
	import Globe from "@lucide/svelte/icons/globe";
	import Bot from "@lucide/svelte/icons/bot";
	import ListTodo from "@lucide/svelte/icons/list-todo";
	import Wrench from "@lucide/svelte/icons/wrench";
	import Plug from "@lucide/svelte/icons/plug";
	import Check from "@lucide/svelte/icons/check";
	import XIcon from "@lucide/svelte/icons/x";
	import Ban from "@lucide/svelte/icons/ban";
	import ExternalLink from "@lucide/svelte/icons/external-link";
	import { getContext } from "svelte";
	import { slide } from "$lib/motion";
	import { pathActions } from "$lib/state/open";

	type ToolLike = Extract<Item, { kind: "tool" | "command" | "fileChange" }>;
	let {
		item,
		task,
		onOutput,
		onStop,
	}: {
		item: ToolLike;
		/** A background shell/monitor this call started. */
		task?: TaskInfo;
		onOutput?: (taskId: string) => void;
		onStop?: (taskId: string) => void;
	} = $props();
	const taskRunning = $derived(task?.status === "running" || task?.status === "pending");

	let open = $state(false);

	function iconFor(name: string) {
		const n = name.toLowerCase();
		if (n === "read" || n === "notebookread") return FileText;
		if (n === "edit" || n === "multiedit" || n === "notebookedit") return FilePen;
		if (n === "write") return FilePlus;
		if (n === "bash" || n === "bashoutput" || n === "killshell") return Terminal;
		if (n === "grep" || n === "glob" || n === "ls" || n === "websearch") return Search;
		if (n === "webfetch") return Globe;
		if (n === "task" || n === "agent") return Bot;
		if (n === "todowrite") return ListTodo;
		if (n.startsWith("mcp__")) return Plug;
		return Wrench;
	}

	const view = $derived.by(() => {
		if (item.kind === "command")
			return { name: "Shell", title: item.command, Icon: Terminal, output: item.output, diffs: [], input: null };
		if (item.kind === "fileChange")
			return {
				name: "Edit",
				title: item.diffs.map((d) => d.path).join(", "),
				Icon: FilePen,
				output: "",
				diffs: item.diffs,
				input: null,
			};
		const name = item.name.startsWith("mcp__") ? item.name.split("__").slice(1).join(" · ") : item.name;
		return { name, title: item.title, Icon: iconFor(item.name), output: item.output ?? "", diffs: item.diffs ?? [], input: item.input };
	});

	// The file a file tool wrote, edited or read, to open from the card.
	const cwd = getContext<(() => string) | undefined>("conv-cwd");
	const FILE_TOOLS = new Set(["write", "edit", "multiedit", "read", "notebookedit", "notebookread"]);
	const filePath = $derived.by((): string | null => {
		let p: string | undefined;
		if (item.kind === "tool" && FILE_TOOLS.has(item.name.toLowerCase())) {
			const inp = item.input as { file_path?: string; notebook_path?: string } | null;
			p = inp?.file_path ?? inp?.notebook_path;
		} else if (item.kind === "fileChange" && item.diffs.length === 1) p = item.diffs[0].path;
		if (!p) return null;
		if (/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(p)) return p;
		const base = cwd?.();
		return base ? `${base.replace(/[\\/]+$/, "")}/${p}` : null;
	});
	const canOpen = $derived(!!filePath && item.status !== "error" && item.status !== "declined" && item.status !== "running" && item.status !== "pending");
	const created = $derived(item.kind === "tool" && item.name === "Write");

	const hasBody = $derived(!!view.output || view.diffs.length > 0 || view.input != null);
	const exitCode = $derived(item.kind === "command" ? item.exitCode : undefined);
</script>

<div class="group/tool text-[13px]" id="tool-{item.id}">
	<div class="flex min-w-0 items-center">
	<button
		class="hover:bg-accent/50 flex w-full min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-start disabled:cursor-default"
		onclick={() => (open = !open)}
		disabled={!hasBody}
	>
		<view.Icon class="text-muted-foreground size-3.5 shrink-0" />
		<span class="shrink-0 font-medium">{view.name}</span>
		<span class="text-muted-foreground min-w-0 truncate font-mono text-[12px]" dir="ltr">{view.title}</span>
		<span class="ms-auto flex shrink-0 items-center gap-1.5">
			{#if task}
				<span class="bg-muted text-muted-foreground rounded px-1.5 py-px text-[11px]">background</span>
				<TaskStatus status={task.status} color="var(--muted-foreground)" size={13} />
			{:else if item.status === "running" || item.status === "pending"}
				<span class="tool-running" aria-label="Running">⏺&#xFE0E;</span>
			{:else if item.status === "done"}
				{#if exitCode !== undefined && exitCode !== 0}
					<span class="text-destructive font-mono text-[11px]">exit {exitCode}</span>
				{:else}
					<Check class="text-ok size-3.5" />
				{/if}
			{:else if item.status === "declined" || item.status === "interrupted"}
				<Ban class="text-muted-foreground size-3.5" />
			{:else}
				<XIcon class="text-destructive size-3.5" />
			{/if}
			{#if hasBody}
				<ChevronRight class="text-muted-foreground size-3.5 transition-transform {open ? 'rotate-90' : ''}" />
			{/if}
		</span>
	</button>
	{#if canOpen && filePath}
		<button
			class="text-muted-foreground hover:text-foreground hover:bg-accent/50 ms-0.5 grid size-6 shrink-0 place-items-center rounded-md transition-opacity {created
				? ''
				: 'opacity-0 group-hover/tool:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100'}"
			aria-label="Open {filePath}"
			title="Open {filePath}"
			onclick={(e) => {
				e.stopPropagation();
				void pathActions.primary({ abs: filePath, dir: false });
			}}><ExternalLink class="size-3.5" /></button
		>
	{/if}
	{#if task && (onOutput || onStop)}
		<span class="text-muted-foreground flex shrink-0 items-center gap-2 ps-1 text-xs">
			{#if onOutput}<button class="hover:text-foreground" onclick={() => onOutput?.(task.id)}>Output</button>{/if}
			{#if taskRunning && onStop}<button class="hover:text-foreground" onclick={() => onStop?.(task.id)}>Stop</button>{/if}
		</span>
	{/if}
	</div>
	{#if open}
		<div class="flex flex-col gap-2 ps-7 pe-1 pt-1 pb-2" transition:slide={{ duration: 220 }}>
			{#if view.diffs.length}
				<DiffView diffs={view.diffs} />
			{:else if view.input != null}
				<pre class="bg-code border-border selectable scrollbar-thin max-h-60 overflow-auto rounded-md border px-2.5 py-2 font-mono text-[12px] whitespace-pre-wrap" dir="ltr">{JSON.stringify(view.input, null, 2)}</pre>
			{/if}
			{#if view.output}
				<pre class="bg-code border-border selectable scrollbar-thin max-h-72 overflow-auto rounded-md border px-2.5 py-2 font-mono text-[12px] whitespace-pre-wrap" dir="auto">{view.output}</pre>
			{/if}
		</div>
	{/if}
</div>

<style>
	.tool-running {
		color: var(--muted-foreground);
		font-size: 11px;
		line-height: 1;
		font-variant-emoji: text;
		animation: tool-blink 1.2s cubic-bezier(0.45, 0, 0.55, 1) infinite alternate;
	}
	@keyframes tool-blink {
		from {
			opacity: 1;
		}
		to {
			opacity: 0.2;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.tool-running {
			animation: none;
		}
	}
</style>
