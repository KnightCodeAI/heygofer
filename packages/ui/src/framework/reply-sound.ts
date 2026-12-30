// with Web Audio; nothing is downloaded. Browsers let a page play sound only after the person has clicked or typed in
// it, so the player is made (and woken) on the first press, not when the first reply comes in.
import { getPrefs } from "./prefs.ts";
import { decoded } from "./routes.ts";

let context: AudioContext | undefined;

function unlock(): void {
	if (!context && !getPrefs().replySound) return;
	try {
		context ??= new AudioContext();
		if (context.state === "suspended") void context.resume();
	} catch {}
}

if (typeof window !== "undefined") {
	for (const kind of ["pointerdown", "keydown"] as const)
		window.addEventListener(kind, unlock, { capture: true, passive: true });
}

export function watching(botId: string): boolean {
	if (typeof document === "undefined") return false;
	if (document.hidden || !document.hasFocus()) return false;
	return decoded(location.pathname)?.startsWith(`/bots/${botId}`) ?? false;
}

export function playReplySound(): void {
	try {
		context ??= new AudioContext();
		if (context.state === "suspended") void context.resume();
		const now = context.currentTime;
		for (const [index, frequency] of [660, 880].entries()) {
			const tone = context.createOscillator();
			const gain = context.createGain();
			tone.type = "sine";
			tone.frequency.value = frequency;
			const start = now + 0.02 + index * 0.12;
			gain.gain.setValueAtTime(0, start);
			gain.gain.linearRampToValueAtTime(0.12, start + 0.02);
			gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.3);
			tone.connect(gain).connect(context.destination);
			tone.start(start);
			tone.stop(start + 0.32);
		}
	} catch {}
}
