<script lang="ts">
	// The working mark: an asterisk whose rays breathe in turn while the
	// whole star turns slowly. Pure CSS animation, so it stays smooth even
	// while the conversation is busy rendering.
	import { reducedMotion } from "$lib/state/ticker.svelte";

	let {
		color = "var(--claude)",
		class: className = "",
		still = false,
	}: { color?: string; class?: string; still?: boolean } = $props();

	const RAYS = [0, 45, 90, 135, 180, 225, 270, 315];
	const animate = $derived(!still && !reducedMotion());
</script>

<span class="spark {className}" class:on={animate} style:color aria-hidden="true">
	<svg viewBox="-12 -12 24 24" width="1em" height="1em">
		<g class="rays">
			{#each RAYS as a, i (a)}
				<g transform="rotate({a})">
					<line class="ray" style:--i={i} x1="0" y1="-1.5" x2="0" y2={i % 2 ? -8 : -10.5} />
				</g>
			{/each}
		</g>
	</svg>
</span>

<style>
	.spark {
		display: inline-grid;
		place-items: center;
		width: 1.15em;
		height: 1em;
		flex-shrink: 0;
		line-height: 1;
	}
	svg {
		overflow: visible;
	}
	.ray {
		stroke: currentColor;
		stroke-width: 2.6;
		stroke-linecap: round;
		transform-box: view-box;
		transform-origin: 0 0;
	}
	.on .rays {
		transform-box: view-box;
		transform-origin: 0 0;
		animation: spark-turn 6s linear infinite;
	}
	.on .ray {
		animation: spark-ray 1.6s cubic-bezier(0.45, 0, 0.55, 1) infinite;
		animation-delay: calc(var(--i) * -0.2s);
	}
	@keyframes spark-turn {
		to {
			transform: rotate(360deg);
		}
	}
	@keyframes spark-ray {
		0%,
		100% {
			transform: scale(1);
		}
		50% {
			transform: scale(0.45);
		}
	}
</style>
