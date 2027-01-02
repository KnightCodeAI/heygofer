import { createHmac } from "node:crypto";
import type { Sql } from "@heygofer/ports";
import { jsonbText } from "@heygofer/protocol";
import { readDoc, updateDoc } from "./docs.ts";

const KEY = "requests";
const KEPT = 20;
const KEPT_MS = 24 * 60 * 60_000;

type Made = { id: string; of?: string; marks: Record<string, string>; at: number };

const sorted = (_key: string, value: unknown) =>
	value && typeof value === "object" && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
		: value;

export class OnceRequest {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #requestId: string | undefined;
	readonly #name: string;

	constructor(sql: Sql, accountId: string, kind: "bot" | "group" | "routine", requestId: string | undefined) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#requestId = requestId;
		this.#name = this.#mark("name", kind);
	}

	async earlier(): Promise<Made | undefined> {
		if (!this.#requestId) return undefined;
		await this.#sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
			`request:${this.#accountId}:${this.#name}`,
		]);
		const made = await readDoc(this.#sql, this.#accountId, KEY, () => ({}) as Record<string, Made>);
		return made[this.#name];
	}

	changed<T extends object>(earlier: Made, now: T, unset: Partial<T>): Partial<T> {
		const before = { ...this.#marks(unset), ...earlier.marks };
		const given = Object.fromEntries(Object.entries(now).filter(([, value]) => value !== undefined));
		const after = { ...unset, ...given };
		const marks = this.#marks(after);
		return Object.fromEntries(
			Object.entries(after).filter(([key]) => marks[key] !== undefined && marks[key] !== before[key]),
		) as Partial<T>;
	}

	async keep(id: string, sent: object, of?: string): Promise<void> {
		if (!this.#requestId) return;
		const now = Date.now();
		const made: Made = { id, ...(of ? { of } : {}), marks: this.#marks(sent), at: now };
		await updateDoc(
			this.#sql,
			this.#accountId,
			KEY,
			() => ({}) as Record<string, Made>,
			({ [this.#name]: _, ...others }) =>
				Object.fromEntries([
					[this.#name, made],
					...Object.entries(others)
						.filter(([, other]) => other.at > now - KEPT_MS)
						.toSorted(([, a], [, b]) => b.at - a.at)
						.slice(0, KEPT - 1),
				]),
		);
	}

	#marks(fields: object): Record<string, string> {
		return Object.fromEntries(
			Object.entries(fields)
				.filter(([, value]) => value !== undefined)
				.map(([key, value]) => [key, this.#mark(key, JSON.stringify(JSON.parse(jsonbText(value)), sorted))]),
		);
	}

	#mark(key: string, text: string): string {
		return createHmac("sha256", this.#requestId ?? "")
			.update(`${key}:${text}`)
			.digest("base64url");
	}
}
