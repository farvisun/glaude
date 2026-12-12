// A one-second clock for elapsed times ("Running tests · 1m 20s"). Ticks
// only while something on screen shows a live time.

class Clock {
	now = $state(Date.now());
	private users = 0;
	private timer: ReturnType<typeof setInterval> | null = null;

	subscribe(): () => void {
		this.users++;
		this.now = Date.now();
		this.sync();
		return () => {
			this.users--;
			this.sync();
		};
	}

	/** Tick while someone shows a live time and the window can be seen (a
	 *  hidden or minimized window has nothing to update). */
	private sync() {
		const want = this.users > 0 && !(typeof document !== "undefined" && document.hidden);
		if (want && !this.timer) {
			this.now = Date.now();
			this.timer = setInterval(() => (this.now = Date.now()), 1000);
		} else if (!want && this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	constructor() {
		if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => this.sync());
	}
}

export const clock = new Clock();
