export class TypedTexts {
	private readonly texts = new Map<string, string>();
	private readonly saves = new Map<string, number>();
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
		this.changed();
	}

	saving = (key: string): boolean => this.saves.has(key);

	async keep(key: string, sent: string, save: Promise<unknown>): Promise<void> {
		this.saves.set(key, (this.saves.get(key) ?? 0) + 1);
		try {
			await save;
			if (this.texts.get(key) === sent) this.texts.delete(key);
		} finally {
			const left = this.saves.get(key)! - 1;
			if (left > 0) this.saves.set(key, left);
			else this.saves.delete(key);
			this.changed();
		}
	}

	private changed(): void {
		for (const listener of this.listeners) listener();
	}
}
