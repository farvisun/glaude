// Svelte transitions that follow Settings → Appearance → Animations and the
// system's reduced-motion setting (duration 0 when either says no).
import { quintOut } from "svelte/easing";
import { fade as fadeT, fly as flyT, slide as slideT, type FadeParams, type FlyParams, type SlideParams } from "svelte/transition";
import { prefs } from "$lib/state/prefs.svelte";

const reduced = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export const motionOn = () => prefs.motion && !reduced();

/** `ms`, or 0 when motion is off. */
export const dur = (ms: number) => (motionOn() ? ms : 0);

export function slide(node: Element, p: SlideParams = {}) {
	return slideT(node, { easing: quintOut, ...p, duration: dur(p.duration ?? 260) });
}

export function fade(node: Element, p: FadeParams = {}) {
	return fadeT(node, { ...p, duration: dur(p.duration ?? 180) });
}

export function fly(node: Element, p: FlyParams = {}) {
	return flyT(node, { easing: quintOut, y: 6, ...p, duration: dur(p.duration ?? 260) });
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** A label coming in: rises a few pixels out of a small blur. */
export function swapIn(_node: Element, p: { duration?: number; y?: number; blur?: number } = {}) {
	const { duration = 220, y = 6, blur = 2 } = p;
	return {
		duration: dur(duration),
		easing: easeInOut,
		css: (t: number, u: number) => `opacity: ${t}; transform: translateY(${u * y}px); filter: blur(${u * blur}px)`,
	};
}

/** The label it replaces: leaves upward into the same blur. */
export function swapOut(_node: Element, p: { duration?: number; y?: number; blur?: number } = {}) {
	const { duration = 180, y = 6, blur = 2 } = p;
	return {
		duration: dur(duration),
		easing: easeInOut,
		css: (t: number, u: number) => `opacity: ${t}; transform: translateY(${-u * y}px); filter: blur(${u * blur}px)`,
	};
}
