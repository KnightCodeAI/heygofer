import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { writeWhole } from "./whole-file.ts";

const SIGN_OUT_WAIT_MS = 5_000;

export interface Keychain {
	isEncryptionAvailable(): boolean;
	encryptString(text: string): Buffer;
	decryptString(data: Buffer): string;
}

interface StoredSession {
	origin: string;
	token: string;
}

export class BotsSession {
	readonly #path: string;
	readonly #keychain: Keychain;
	readonly #origin: string;
	readonly #fetch: typeof fetch;
	readonly #ended: (() => void) | undefined;
	#left: string | undefined;
	#unnamed = false;

	constructor(input: {
		path: string;
		keychain: Keychain;
		origin?: string;
		fetch?: typeof fetch;
		ended?: () => void;
	}) {
		this.#path = input.path;
		this.#keychain = input.keychain;
		this.#origin = input.origin ?? "https://bots.knightcode.dev";
		this.#fetch = input.fetch ?? fetch;
		this.#ended = input.ended;
	}

	save(token: string): void {
		if (!this.#keychain.isEncryptionAvailable())
			throw new Error("The system keychain is not available, so the session is not kept.");
		mkdirSync(dirname(this.#path), { recursive: true });
		this.#write({ origin: this.#origin, token });
		this.#left = undefined;
	}

	#write(session: StoredSession): void {
		writeWhole(this.#path, this.#keychain.encryptString(JSON.stringify(session)));
		this.#unnamed = false;
	}

	get leftWithoutServer(): boolean {
		return this.#unnamed && existsSync(this.#path);
	}

	#stored(): StoredSession | undefined {
		if (!existsSync(this.#path)) return undefined;
		try {
			const text = this.#keychain.decryptString(readFileSync(this.#path));
			return text.startsWith("{") ? (JSON.parse(text) as StoredSession) : this.#adopt(text);
		} catch {
			return undefined;
		}
	}

	#adopt(token: string): StoredSession {
		const session = { origin: this.#origin, token };
		this.#unnamed = true;
		try {
			this.#write(session);
		} catch (error) {
			console.error("session: the server of a session from an earlier version was not saved", error);
		}
		return session;
	}

	#token(): string | undefined {
		const stored = this.#stored();
		if (!stored || stored.token === this.#left) return undefined;
		if (stored.origin === this.#origin) return stored.token;
		this.#remove(stored.token);
		return undefined;
	}

	#remove(token: string | undefined): void {
		this.#left = token;
		for (const path of [this.#path, `${this.#path}.new`])
			try {
				rmSync(path, { force: true });
			} catch (error) {
				console.error("session: the stored session was not removed", error);
			}
	}

	get signedIn(): boolean {
		return this.#token() !== undefined;
	}

	signOut(): void {
		this.#remove(this.#token() ?? this.#left);
	}

	async end(): Promise<void> {
		const token = this.#token();
		this.signOut();
		if (token) await this.revoke(token);
	}

	async revoke(token: string): Promise<void> {
		await this.#fetch(`${this.#origin}/auth/sign-out`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(SIGN_OUT_WAIT_MS),
		})
			.then((response) => {
				if (!response.ok) throw new Error(`HeyGofer answered ${response.status}`);
			})
			.catch((error: unknown) => console.error("sign-out: the session was not ended on the server", error));
	}

	async read(path: string): Promise<Response> {
		const token = this.#token();
		if (!token) return new Response(null, { status: 401 });
		return this.#fetch(`${this.#origin}${path}`, { headers: { authorization: `Bearer ${token}` } });
	}

	async ticket(scope: "socket" | "screen" | "api"): Promise<{ ticket: string; expiresAt: number }> {
		const token = this.#token();
		if (!token) throw new Error("Not signed in to HeyGofer.");
		const response = await this.#fetch(`${this.#origin}/api/tickets`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		if (response.status === 401) {
			if (this.#token() === token) {
				this.#ended?.();
				this.signOut();
			}
			throw new Error("The HeyGofer session ended; sign in again.");
		}
		if (!response.ok) throw new Error(`HeyGofer answered ${response.status}`);
		return (await response.json()) as { ticket: string; expiresAt: number };
	}
}
