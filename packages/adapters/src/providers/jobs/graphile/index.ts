import {
	type AddJobFunction,
	makeWorkerUtils,
	run,
	type Runner,
	type Task,
	type TaskList,
	type WorkerUtils,
} from "graphile-worker";
import pg from "pg";
import type { JobName, JobPayloads } from "@heygofer/ports";

declare global {
	namespace GraphileWorker {
		interface Tasks extends JobPayloads {}
	}
}

export type JobHandlers = { [N in JobName]: (payload: JobPayloads[N]) => Promise<void> };

export interface AddJobOptions {
	jobKey?: string;
	runAt?: Date;
	queue?: string;
	onlyIfMissing?: boolean;
	maxAttempts?: number;
}

export interface JobAdder {
	add<N extends JobName>(name: N, payload: JobPayloads[N], options?: AddJobOptions): Promise<void>;
	remove(jobKey: string): Promise<void>;
	close(): Promise<void>;
}

export async function openJobAdder(connectionString: string): Promise<JobAdder> {
	const pool = ownedPool(connectionString, 2);
	const utils: WorkerUtils = await makeWorkerUtils({ pgPool: pool });
	return {
		add: (name, payload, options) => addJob(utils.addJob, name, payload, options),
		remove: async (jobKey) => {
			await utils.withPgClient((client) => client.query("SELECT graphile_worker.remove_job($1)", [jobKey]));
		},
		close: async () => {
			await utils.release();
			await pool.end();
		},
	};
}

export interface WorkerOptions {
	connectionString: string;
	handlers: JobHandlers;
	concurrency?: number;
	crontab?: string;
}

/**
 * A pool graphile-worker is given rather than one it makes: on release it drops its own pool's error listener before an
 * unawaited `end()`, so a connection the server closes meanwhile (a restart, a dropped database) crashed the process.
 * This one keeps its listener, and its owner awaits `end()`.
 */
function ownedPool(connectionString: string, max: number): pg.Pool {
	const pool = new pg.Pool({ connectionString, max });
	pool.on("error", (error) => console.error("job queue pool", error.message));
	// A checked-out connection's error is raised again by its next query; unheard here, it would crash the process.
	pool.on("connect", (client) => client.on("error", () => undefined));
	return pool;
}

export async function startWorker(options: WorkerOptions): Promise<Runner> {
	const taskList: TaskList = {};
	for (const [name, handler] of Object.entries(options.handlers) as [JobName, (payload: never) => Promise<void>][]) {
		const task: Task = (payload) => handler(payload as never);
		taskList[name] = task;
	}
	const pool = ownedPool(options.connectionString, 10);
	const runner = await run({
		pgPool: pool,
		concurrency: options.concurrency ?? 4,
		taskList,
		...(options.crontab ? { crontab: options.crontab } : {}),
		noHandleSignals: true,
	});
	const stop = runner.stop.bind(runner);
	runner.stop = async (...args) => {
		await stop(...args);
		await pool.end();
	};
	return runner;
}

async function addJob<N extends JobName>(
	add: AddJobFunction,
	name: N,
	payload: JobPayloads[N],
	options: AddJobOptions = {},
): Promise<void> {
	await add<JobName>(name, payload, {
		...(options.jobKey
			? {
					jobKey: options.jobKey,
					jobKeyMode: options.onlyIfMissing ? ("unsafe_dedupe" as const) : ("replace" as const),
				}
			: {}),
		...(options.runAt ? { runAt: options.runAt } : {}),
		...(options.queue ? { queueName: options.queue } : {}),
		...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
	});
}
export { jobQueueTemplateVariant, migrateJobQueue } from "./migrate.ts";
