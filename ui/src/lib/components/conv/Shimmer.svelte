<script lang="ts">
	// Text with a highlight sweeping across it, as Claude shows while it works.
	import type { Snippet } from "svelte";

	let {
		color = "currentColor",
		class: className = "",
		children,
	}: { color?: string; class?: string; children: Snippet } = $props();
</script>

<span class="shimmer {className}" style:--shimmer-color={color}>{@render children()}</span>

<style>
	/* A soft band of light sweeps the text; ease-in-out so it glides in and
	   out instead of ticking across at a constant speed. The band stays in
	   the middle third, so the loop restarts where it cannot be seen. */
	.shimmer {
		--shimmer-hi: color-mix(in oklab, var(--shimmer-color), white var(--shimmer-lift, 35%));
		background: linear-gradient(
			90deg,
			var(--shimmer-color) 0%,
			var(--shimmer-color) 38%,
			var(--shimmer-hi) 50%,
			var(--shimmer-color) 62%,
			var(--shimmer-color) 100%
		);
		background-size: 300% 100%;
		-webkit-background-clip: text;
		background-clip: text;
		color: transparent;
		animation: shimmer 2.2s cubic-bezier(0.45, 0, 0.55, 1) infinite;
	}
	:global(.dark) .shimmer {
		--shimmer-hi: color-mix(in oklab, var(--shimmer-color), white var(--shimmer-lift, 45%));
	}
	@keyframes shimmer {
		from {
			background-position: 100% 0;
		}
		to {
			background-position: 0% 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.shimmer {
			animation: none;
			background: none;
			color: var(--shimmer-color);
		}
	}
</style>
