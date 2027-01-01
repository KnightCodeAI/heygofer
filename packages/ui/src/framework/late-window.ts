export type Opened = { closed: boolean; opener: unknown; location: { replace(url: string): void }; close(): void };

const openTab = (url: string): Opened | null => window.open(url, "_blank");

export function lateWindow(open: (url: string) => Opened | null = openTab) {
	const early = open("");
	return {
		go(url: string): boolean {
			const target = early && !early.closed ? early : open(url);
			if (!target) return false;
			target.opener = null;
			if (target === early) target.location.replace(url);
			return true;
		},
		close: () => early?.close(),
	};
}
