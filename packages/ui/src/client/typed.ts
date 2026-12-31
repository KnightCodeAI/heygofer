export class TypedTexts {
	private readonly texts = new Map<string, string>();
	private readonly listeners = new Set<() => void>();

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	get(key: string): string | undefined {
		return this.texts.get(key);
	}

	set(key: string, text: string | undefined): void {
		if (text === undefined) this.texts.delete(key);
		else this.texts.set(key, text);
		for (const listener of this.listeners) listener();
	}
}
