let early: { pressed: boolean; stop: () => void } | undefined;

export const isSearchKey = (event: KeyboardEvent) =>
	event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;

export function hearSearchKey(): void {
	const listener = (event: KeyboardEvent) => {
		if (!isSearchKey(event)) return;
		event.preventDefault();
		heard.pressed = true;
	};
	const heard = { pressed: false, stop: () => window.removeEventListener("keydown", listener) };
	window.addEventListener("keydown", listener);
	early = heard;
}

export function searchKeyWasPressed(): boolean {
	const heard = early;
	early = undefined;
	heard?.stop();
	return heard?.pressed ?? false;
}
