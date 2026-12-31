import type { Database, Sql } from "@heygofer/ports";
import type { SnapshotHandle } from "./provider.ts";
import { UnreadableSave } from "./workspace.ts";

export interface Lease {
	generation: number;
	job: string;
}

export interface SaveRecord {
	generation: number;
	job: string;
	state: "leased" | "completed" | "failed" | "fenced";
	completedAt?: number;
}

export class Fenced extends Error {
	constructor(generation: number) {
		super(`save ${generation} was fenced by a newer save`);
		this.name = "Fenced";
	}
}

export const SNAPSHOT_TTL_MS = 30 * 86_400_000;

export type RestorePlan =
	{ kind: "snapshot"; handle: SnapshotHandle } | { kind: "archive"; generation: number } | { kind: "fresh" };

type Row = { generation: number; job: string; state: SaveRecord["state"]; completed_at: string | null };

export class SaveCoordinator {
	readonly #database: Database;
	readonly #accountId: string;
	readonly #computer: string;
	readonly #upload: (lease: Lease) => Promise<void>;
	readonly #now: () => number;

	constructor(
		database: Database,
		accountId: string,
		computer: string,
		upload: (lease: Lease) => Promise<void>,
		now: () => number = Date.now,
	) {
		this.#database = database;
		this.#accountId = accountId;
		this.#computer = computer;
		this.#upload = upload;
		this.#now = now;
	}

	#sql<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
		return this.#database.account(this.#accountId, work);
	}

	acquire(job: string): Promise<Lease> {
		return this.#sql(async (sql) => {
			await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`computer-saves:${this.#computer}`]);
			const { rows } = await sql.query<{ g: number | null }>(
				"SELECT MAX(generation) AS g FROM computer_saves WHERE computer = $1",
				[this.#computer],
			);
			const generation = (rows[0]?.g ?? 0) + 1;
			await sql.query("UPDATE computer_saves SET state = 'fenced' WHERE computer = $1 AND state = 'leased'", [
				this.#computer,
			]);
			await sql.query(
				"INSERT INTO computer_saves (account_id, computer, generation, job, state) VALUES ($1, $2, $3, $4, 'leased')",
				[this.#accountId, this.#computer, generation, job],
			);
			return { generation, job };
		});
	}

	#holds(sql: Sql, lease: Lease): Promise<boolean> {
		return sql
			.query<Row>("SELECT * FROM computer_saves WHERE computer = $1 AND generation = $2", [
				this.#computer,
				lease.generation,
			])
			.then(({ rows }) => rows[0]?.state === "leased" && rows[0].job === lease.job);
	}

	async save(lease: Lease): Promise<{ generation: number }> {
		if (!(await this.#sql((sql) => this.#holds(sql, lease)))) throw new Fenced(lease.generation);
		try {
			await this.#upload(lease);
		} catch (error) {
			await this.#sql(async (sql) => {
				if (await this.#holds(sql, lease))
					await sql.query("UPDATE computer_saves SET state = 'failed' WHERE computer = $1 AND generation = $2", [
						this.#computer,
						lease.generation,
					]);
			});
			throw error;
		}
		const published = await this.#sql(async (sql) => {
			const { rowCount } = await sql.query(
				"UPDATE computer_saves SET state = 'completed', completed_at = $1 WHERE computer = $2 AND generation = $3 AND state = 'leased' AND job = $4",
				[this.#now(), this.#computer, lease.generation, lease.job],
			);
			return rowCount === 1;
		});
		if (!published) throw new Fenced(lease.generation);
		return { generation: lease.generation };
	}

	async latestCompleted(): Promise<SaveRecord | undefined> {
		const { rows } = await this.#sql((sql) =>
			sql.query<Row>(
				"SELECT * FROM computer_saves WHERE computer = $1 AND state = 'completed' ORDER BY generation DESC LIMIT 1",
				[this.#computer],
			),
		);
		const row = rows[0];
		return (
			row && {
				generation: row.generation,
				job: row.job,
				state: row.state,
				...(row.completed_at !== null ? { completedAt: Number(row.completed_at) } : {}),
			}
		);
	}

	async giveUpUnreadable(open: (generation: number) => AsyncIterable<Uint8Array>): Promise<void> {
		for (let latest = await this.latestCompleted(); latest; latest = await this.latestCompleted()) {
			const { generation } = latest;
			try {
				const pieces = open(generation)[Symbol.asyncIterator]();
				while (!(await pieces.next()).done);
				return;
			} catch (error) {
				if (!(error instanceof UnreadableSave)) throw error;
				console.error(`computer ${this.#computer}: save ${generation} given up, since it can't be read`, error);
			}
			await this.#sql((sql) =>
				sql.query("UPDATE computer_saves SET state = 'failed' WHERE computer = $1 AND generation = $2", [
					this.#computer,
					generation,
				]),
			);
		}
	}

	async recordSnapshot(handle: SnapshotHandle): Promise<void> {
		await this.#sql((sql) =>
			sql.query(
				`INSERT INTO computer_snapshots (id, account_id, computer, generation, created_at, used_at) VALUES ($1, $2, $3, $4, $5, $5)
				 ON CONFLICT (id) DO UPDATE SET generation = excluded.generation, created_at = excluded.created_at, used_at = excluded.used_at`,
				[handle.id, this.#accountId, this.#computer, handle.generation, handle.createdAt],
			),
		);
	}

	async restorePlan(): Promise<RestorePlan> {
		const latest = await this.latestCompleted();
		if (!latest) return { kind: "fresh" };
		return this.#sql(async (sql) => {
			const { rows } = await sql.query<{ id: string; generation: number; created_at: string; used_at: string }>(
				"SELECT * FROM computer_snapshots WHERE computer = $1 AND generation = $2 ORDER BY created_at DESC LIMIT 1",
				[this.#computer, latest.generation],
			);
			const snapshot = rows[0];
			if (snapshot && this.#now() - Number(snapshot.used_at) < SNAPSHOT_TTL_MS) {
				await sql.query("UPDATE computer_snapshots SET used_at = $1 WHERE id = $2", [this.#now(), snapshot.id]);
				return {
					kind: "snapshot",
					handle: { id: snapshot.id, generation: snapshot.generation, createdAt: Number(snapshot.created_at) },
				};
			}
			return { kind: "archive", generation: latest.generation };
		});
	}
}
