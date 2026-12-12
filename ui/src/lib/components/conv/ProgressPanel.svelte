<script lang="ts">
	import type { Conversation } from "$lib/state/conversations.svelte";
	import type { Item, PlanStep, TurnState } from "$lib/types";
	import PlanCard from "./PlanCard.svelte";
	import ActivityTimeline from "./ActivityTimeline.svelte";
	import { fmtClock, fmtDuration } from "$lib/format";
	import TextSwap from "./TextSwap.svelte";
	import ResponsiveDialog from "../ResponsiveDialog.svelte";
	import { Button } from "$lib/components/ui/button";
	import ChartNoAxesGantt from "@lucide/svelte/icons/chart-no-axes-gantt";
	import { slide } from "$lib/motion";
	import Bot from "@lucide/svelte/icons/bot";
	import Spark from "./Spark.svelte";
	import Check from "@lucide/svelte/icons/check";
	import Terminal from "@lucide/svelte/icons/terminal";
	import Workflow from "@lucide/svelte/icons/workflow";
	import Eye from "@lucide/svelte/icons/eye";
	import TaskStatus from "./TaskStatus.svelte";
	import { convActions } from "$lib/state/sessions";
	import { ui } from "$lib/state/ui.svelte";
	import type { TaskInfo } from "$lib/types";

	let { conv }: { conv: Conversation } = $props();

	let now = $state(Date.now());
	$effect(() => {
		if (!conv.turnStartedAt) return;
		now = Date.now();
		const t = setInterval(() => (now = Date.now()), 500);
		return () => clearInterval(t);
	});

	const stateLabel: Record<TurnState, string> = {
		idle: "Idle",
		starting: "Starting session",
		requesting: "Waiting for the model",
		thinking: "Thinking",
		writing: "Writing",
		tool: "Running a tool",
		compacting: "Compacting context",
		retrying: "Retrying",
		waitingPermission: "Waiting for your approval",
	};

	// Latest todo list: Codex plan items or Claude TodoWrite input.
	const todos = $derived.by((): { steps: PlanStep[]; explanation?: string } | null => {
		for (let i = conv.items.length - 1; i >= 0; i--) {
			const it = conv.items[i];
			if (it.kind === "plan") return { steps: it.steps, explanation: it.explanation };
			if (it.kind === "tool" && it.name === "TodoWrite") {
				const list = (it.input as { todos?: { content: string; status: string; activeForm?: string }[] })?.todos ?? [];
				return {
					steps: list.map((t) => ({
						text: t.status === "in_progress" && t.activeForm ? t.activeForm : t.content,
						status: t.status === "in_progress" ? "inProgress" : t.status,
					})),
				};
			}
		}
		return null;
	});

	const current = $derived.by(() => {
		for (let i = conv.items.length - 1; i >= 0; i--) {
			const it = conv.items[i];
			if ((it.kind === "tool" || it.kind === "command") && it.status === "running") return it;
		}
		return null;
	});

	type ToolItem = Extract<Item, { kind: "tool" }>;
	// Only work in progress: live tasks that are running, then subagent calls
	// still running in the turn. Finished ones leave the list.
	const tasks = $derived.by(() => {
		const live = Object.values(conv.tasks)
			.filter((t) => t.status === "running" || t.status === "pending")
			.sort((a, b) => b.startedAt - a.startedAt);
		const known = new Set(Object.values(conv.tasks).map((t) => t.toolUseId));
		const calls = conv.items
			.filter((i): i is ToolItem => i.kind === "tool" && (i.name === "Task" || i.name === "Agent") && i.status === "running" && !known.has(i.id))
			.map(
				(t): TaskInfo => ({
					id: t.id,
					toolUseId: t.id,
					kind: "agent",
					description: t.title,
					status: "running",
					background: false,
					startedAt: 0,
				}),
			);
		return [...live, ...calls.reverse()].slice(0, 30);
	});
	let timelineOpen = $state(false);

	const iconOf = (t: TaskInfo) => (t.kind === "shell" || t.kind === "monitor" ? Terminal : t.kind === "workflow" ? Workflow : Bot);
	const isLive = (t: TaskInfo) => !!conv.tasks[t.id];
	const running = (t: TaskInfo) => t.status === "running" || t.status === "pending";
	function reveal(t: TaskInfo) {
		const el = t.toolUseId ? document.getElementById(`tool-${t.toolUseId}`) : null;
		el?.scrollIntoView({ behavior: "smooth", block: "center" });
	}

	const sparkColor = $derived(conv.provider === "codex" ? "var(--codex)" : "var(--claude)");
	const elapsed = $derived(conv.turnStartedAt ? Math.max(0, now - conv.turnStartedAt) : null);
</script>

<div class="scrollbar-thin flex h-full w-full flex-col gap-5 overflow-y-auto px-3 py-3 text-[13px]">
	<section>
		<h3 class="text-muted-foreground flex items-center pb-1.5 text-xs font-medium">
			Now
			<Button
				variant="ghost"
				size="sm"
				class="text-muted-foreground hover:text-foreground ms-auto -me-1 h-6 gap-1 px-1.5 text-[11px] font-normal"
				title="Where the time of the latest turn went"
				onclick={() => (timelineOpen = true)}><ChartNoAxesGantt class="size-3" />Timeline</Button
			>
		</h3>
		<div class="now-card border-border bg-background/60 flex flex-col gap-1 rounded-lg border px-2.5 py-2" data-busy={conv.turn !== "idle" ? "" : undefined}>
			<div class="flex h-5 min-w-0 items-center gap-2">
				<span class="grid size-4 shrink-0 place-items-center">
					<TextSwap key={conv.turn === "idle"}>
						{#if conv.turn !== "idle"}
							<Spark color={sparkColor} class="text-[14px]" />
						{:else}
							<span class="bg-muted-foreground/50 size-2 rounded-full"></span>
						{/if}
					</TextSwap>
				</span>
				<TextSwap key={conv.turn} class="min-w-0 flex-1">
					<span class="truncate {conv.turn === 'waitingPermission' ? 'text-attention font-medium' : ''}">{stateLabel[conv.turn]}</span>
				</TextSwap>
				{#if elapsed != null}<span class="text-muted-foreground shrink-0 text-xs tabular-nums">{fmtClock(elapsed)}</span>{/if}
			</div>
			<!-- What it is doing right now: one line that swaps as it moves on. -->
			<div class="text-muted-foreground h-4 min-w-0 text-xs">
				<TextSwap key={current?.id ?? conv.turnDetail ?? (conv.turn === "idle" ? "idle" : "")} class="w-full">
					{#if current}
						<span class="truncate font-mono" dir="ltr">{current.kind === "command" ? current.command : `${current.name} ${current.title}`}</span>
					{:else if conv.turnDetail}
						<span class="truncate" dir="auto">{conv.turnDetail}</span>
					{:else if conv.turn === "idle" && conv.lastTurnMs}
						<span class="truncate">Last turn took {fmtDuration(conv.lastTurnMs)}</span>
					{:else if conv.turn === "idle"}
						<span class="truncate">Waiting for your message</span>
					{/if}
				</TextSwap>
			</div>
		</div>
	</section>

	<ResponsiveDialog bind:open={timelineOpen} title="Timeline" description="Each tool call of the latest turn and how long it took." class="sm:max-w-xl">
		<div class="scrollbar-thin max-h-[60vh] overflow-y-auto pe-1 text-[13px]">
			<ActivityTimeline {conv} onReveal={() => (timelineOpen = false)} />
		</div>
		{#snippet actions()}
			<Button variant="ghost" onclick={() => (timelineOpen = false)}>Close</Button>
		{/snippet}
	</ResponsiveDialog>

	<section>
		<h3 class="text-muted-foreground pb-1.5 text-xs font-medium">Plan</h3>
		{#if todos?.steps.length}
			<PlanCard steps={todos.steps} explanation={todos.explanation} compact />
		{:else}
			<p class="text-muted-foreground text-xs">The agent hasn't made a todo list in this conversation.</p>
		{/if}
	</section>

	<section>
		<h3 class="text-muted-foreground flex items-center pb-1.5 text-xs font-medium">
			Tasks
			{#if tasks.length}<span class="ms-auto tabular-nums">{tasks.length} running</span>{/if}
		</h3>
		{#if tasks.length}
			<ul class="flex flex-col gap-1">
				{#each tasks as t (t.id)}
					{@const Icon = iconOf(t)}
					{@const doing = t.activity ?? (t.lastTool ? `Using ${t.lastTool}` : (t.subagentType ?? t.kind))}
					<li class="group/task hover:bg-accent/40 flex flex-col rounded-md px-1.5 py-1" transition:slide={{ duration: 240 }}>
						<button class="flex min-w-0 items-center gap-2 text-start" onclick={() => reveal(t)}>
							<Icon class="text-muted-foreground size-3.5 shrink-0" />
							<span class="min-w-0 truncate" dir="auto">{t.description || t.subagentType || t.kind}</span>
							<span class="ms-auto shrink-0"><TaskStatus status={t.status} color={sparkColor} size={12} /></span>
						</button>
						<div class="text-muted-foreground flex items-center gap-2 ps-5.5 text-[11px]">
							<TextSwap key={doing} class="min-w-0 flex-1">
								<span class="min-w-0 truncate" dir="auto">{doing}</span>
							</TextSwap>
							{#if isLive(t)}
								<span class="ms-auto flex shrink-0 gap-2 opacity-0 transition-opacity group-hover/task:opacity-100 focus-within:opacity-100">
									{#if t.kind === "shell" || t.kind === "monitor"}
										<button class="hover:text-foreground" aria-label="Show output" onclick={() => (ui.taskOutput = { convId: conv.id, taskId: t.id })}
											><Eye class="size-3" /></button
										>
									{/if}
									{#if running(t)}
										<button class="hover:text-foreground" onclick={() => convActions.stopTask(conv, t.id)}>Stop</button>
									{/if}
								</span>
							{/if}
						</div>
					</li>
				{/each}
			</ul>
		{:else}
			<p class="text-muted-foreground text-xs" in:slide={{ duration: 240 }}>Nothing running. Subagents, background shells and workflows show up here while they work.</p>
		{/if}
	</section>
</div>
