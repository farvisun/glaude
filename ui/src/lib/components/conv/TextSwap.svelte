<script lang="ts">
	// Content that changes in place: the old copy leaves upward through a
	// small blur while the new one rises in, both in the same grid cell so
	// nothing around them moves vertically.
	import type { Snippet } from "svelte";
	import { swapIn, swapOut } from "$lib/motion";

	let { key, children, class: cls = "" }: { key: unknown; children: Snippet; class?: string } = $props();
</script>

<span class="text-swap {cls}">
	{#key key}
		<span class="text-swap-item" in:swapIn out:swapOut>{@render children()}</span>
	{/key}
</span>

<style>
	.text-swap {
		display: inline-grid;
		min-width: 0;
	}
	.text-swap-item {
		grid-area: 1 / 1;
		min-width: 0;
		display: inline-flex;
		align-items: center;
		gap: inherit;
	}
</style>
