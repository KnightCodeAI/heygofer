import { isDeepStrictEqual } from "node:util";
import type { Sql } from "@heygofer/ports";
import { jsonbText } from "@heygofer/protocol";
import { readDoc, updateDoc } from "./docs.ts";

const KEY = "requests";
const KEPT = 20;
const KEPT_MS = 24 * 60 * 60_000;

type Made<T> = { id: string; sent: T; at: number };

export class OnceRequest<T extends object> {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #name: string;

	constructor(sql: Sql, accountId: string, kind: "bot" | "group" | "routine", requestId: string | undefined) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#name = requestId ? `${kind}:${requestId}` : "";
	}

	async earlier(): Promise<Made<T> | undefined> {
		if (!this.#name) return undefined;
		await this.#sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
			`request:${this.#accountId}:${this.#name}`,
		]);
		const made = await readDoc(this.#sql, this.#accountId, KEY, () => ({}) as Record<string, Made<T>>);
		return made[this.#name];
	}

	async keep(id: string, sent: T): Promise<void> {
		if (!this.#name) return;
		const now = Date.now();
		await updateDoc(
			this.#sql,
			this.#accountId,
			KEY,
			() => ({}) as Record<string, Made<T>>,
			({ [this.#name]: _, ...others }) =>
				Object.fromEntries([
					[this.#name, { id, sent, at: now }],
					...Object.entries(others)
						.filter(([, made]) => made.at > now - KEPT_MS)
						.toSorted(([, a], [, b]) => b.at - a.at)
						.slice(0, KEPT - 1),
				]),
		);
	}
}

export function changedSince<T extends object>(sent: T, now: T, unset: Partial<T>): Partial<T> {
	const before: Record<string, unknown> = { ...unset, ...sent };
	const after: Record<string, unknown> = { ...unset, ...JSON.parse(jsonbText(now)) };
	return Object.fromEntries(
		Object.entries(after).filter(([key, value]) => !isDeepStrictEqual(value, before[key])),
	) as Partial<T>;
}
