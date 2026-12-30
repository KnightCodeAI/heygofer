import { jsonbText, type SignInState } from "@heygofer/protocol";
import { SignIns } from "@heygofer/core/vault";
import { type Fanout, inAccount, publish, topics } from "@heygofer/db";
import type { AuthInteraction } from "@knightcode/ai";
import type pg from "pg";

export interface WebSignIns {
	begin(
		accountId: string,
		provider: string,
		login: (interaction: AuthInteraction) => Promise<unknown>,
	): Promise<SignInState>;
	read(accountId: string, provider: string): Promise<SignInState>;
	answer(accountId: string, provider: string, value: string): Promise<SignInState>;
	cancel(accountId: string, provider: string): Promise<void>;
	close(): void;
}

export function webSignIns(pool: pg.Pool, fanout: Pick<Fanout, "subscribe">): WebSignIns {
	const running = new Map<string, { signIns: SignIns; attempt: string; stopListening: () => void }>();
	const keyOf = (accountId: string, provider: string) => `${accountId}\u0000${provider}`;
	const save = (accountId: string, provider: string, attempt: string, state: SignInState) =>
		inAccount(pool, accountId, (db) =>
			db.query("UPDATE sign_in_attempts SET state = $1, updated_at = $2 WHERE provider = $3 AND attempt = $4", [
				jsonbText(state),
				Date.now(),
				provider,
				attempt,
			]),
		).catch((error: unknown) => console.error("sign-in state", error));

	const take = async (accountId: string, provider: string) => {
		const held = running.get(keyOf(accountId, provider));
		if (!held) return;
		const { rows } = await inAccount(pool, accountId, (db) =>
			db.query<{ answer: string | null; cancelled: boolean }>(
				// RETURNING sees the row after the update, so the waiting answer is read in the same statement before it clears.
				`UPDATE sign_in_attempts s SET answer = NULL
				 FROM (SELECT answer FROM sign_in_attempts WHERE provider = $1 AND attempt = $2 FOR UPDATE) waiting
				 WHERE s.provider = $1 AND s.attempt = $2
				 RETURNING waiting.answer, s.cancelled`,
				[provider, held.attempt],
			),
		);
		const row = rows[0];
		if (!row || row.cancelled) return stop(accountId, provider);
		if (row.answer !== null) held.signIns.answer(provider, row.answer);
	};

	const stop = (accountId: string, provider: string) => {
		const held = running.get(keyOf(accountId, provider));
		if (!held) return;
		running.delete(keyOf(accountId, provider));
		held.stopListening();
		held.signIns.cancel(provider);
	};

	return {
		async begin(accountId, provider, login) {
			stop(accountId, provider);
			const attempt = crypto.randomUUID();
			await inAccount(pool, accountId, (db) =>
				db.query(
					`INSERT INTO sign_in_attempts (account_id, provider, attempt, state, updated_at) VALUES ($1, $2, $3, $4, $5)
					 ON CONFLICT (account_id, provider) DO UPDATE SET attempt = excluded.attempt, state = excluded.state, answer = NULL, cancelled = false, updated_at = excluded.updated_at`,
					[accountId, provider, attempt, JSON.stringify({ status: "waiting" }), Date.now()],
				),
			);
			await publish(pool, { topic: topics.signIn(accountId, provider) });
			let saving = Promise.resolve();
			const signIns = new SignIns((_provider, state) => {
				saving = saving.then(async () => void (await save(accountId, provider, attempt, state)));
				if (state.status === "connected" || state.status === "failed") {
					const held = running.get(keyOf(accountId, provider));
					if (held?.attempt === attempt) {
						running.delete(keyOf(accountId, provider));
						held.stopListening();
					}
				}
			});
			const stopListening = fanout.subscribe(
				topics.signIn(accountId, provider),
				() => void take(accountId, provider).catch((error: unknown) => console.error("sign-in", error)),
			);
			running.set(keyOf(accountId, provider), { signIns, attempt, stopListening });
			const first = await signIns.begin(provider, login);
			await saving;
			return first;
		},

		async read(accountId, provider) {
			const held = running.get(keyOf(accountId, provider));
			if (held) return held.signIns.read(provider);
			const { rows } = await inAccount(pool, accountId, (db) =>
				db.query<{ state: SignInState; cancelled: boolean }>(
					"SELECT state, cancelled FROM sign_in_attempts WHERE provider = $1",
					[provider],
				),
			);
			const row = rows[0];
			return row && !row.cancelled ? row.state : { status: "idle" };
		},

		async answer(accountId, provider, value) {
			const held = running.get(keyOf(accountId, provider));
			if (held) return held.signIns.answer(provider, value);
			await inAccount(pool, accountId, (db) =>
				db.query("UPDATE sign_in_attempts SET answer = $1 WHERE provider = $2", [value, provider]),
			);
			await publish(pool, { topic: topics.signIn(accountId, provider) });
			const { question, ...state } = await this.read(accountId, provider);
			return state.needsCode || question ? { ...state, needsCode: false } : state;
		},

		async cancel(accountId, provider) {
			stop(accountId, provider);
			await inAccount(pool, accountId, (db) =>
				db.query("UPDATE sign_in_attempts SET cancelled = true, answer = NULL WHERE provider = $1", [provider]),
			);
			await publish(pool, { topic: topics.signIn(accountId, provider) });
		},

		close() {
			for (const key of running.keys()) {
				const [accountId, provider] = key.split("\u0000") as [string, string];
				stop(accountId, provider);
			}
		},
	};
}
