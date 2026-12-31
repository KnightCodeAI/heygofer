import { serve } from "@hono/node-server";
import { createBotRunner, registerSignInFlows, startRecovery } from "@heygofer/adapters";
import { ensureE2BTemplate } from "@heygofer/adapters/providers/computer/e2b";
import { startWorker } from "@heygofer/adapters/providers/jobs/graphile";
import { databasePackageDir, loginIsBound, migrationFolders, UNBOUND_LOGIN_WARNING, waitForMigrations } from "@heygofer/db";
import { composeWorker } from "./composition.ts";
import { createHealthApp } from "./health.ts";
import { CRONTAB, jobHandlers } from "./jobs.ts";

registerSignInFlows();
const composition = await composeWorker(process.env);
if (!(await loginIsBound(composition.pool).catch(() => true))) console.warn(`WARNING: ${UNBOUND_LOGIN_WARNING}`);
await waitForMigrations(composition.pool, migrationFolders(databasePackageDir(process.env)), () =>
	console.info("bots-worker: waiting for the migrations of this release; they run before the api starts"),
);
if (composition.computerTemplate) {
	const template = composition.computerTemplate;
	void ensureE2BTemplate({ ...template, log: (line) => console.info(`e2b template: ${line}`) }).then(
		(state) =>
			state === "built"
				? console.info(`e2b template ${template.name} is ready: bots can start computers`)
				: state === "building"
					? console.info(`e2b template ${template.name} is being built elsewhere`)
					: undefined,
		(error: unknown) =>
			console.warn(
				`WARNING: the E2B template ${template.name} could not be built, so bots have no computers until the worker restarts: ${error instanceof Error ? error.message : String(error)}`,
			),
	);
}
const counts: Record<string, number> = {};
let running = false;

const bots = createBotRunner({
	pool: composition.pool,
	fanout: composition.fanout,
	harnessOptions: composition.host.harnessOptions,
	inputHooks: composition.host.inputHooks,
	onOpen: async (bot) => {
		await composition.host.onOpen(bot);
		await composition.inputs.onOpen(bot);
	},
	onClose: async (bot) => {
		composition.inputs.onClose(bot);
		await composition.host.onClose(bot);
	},
	onWake: (bot, wake) => composition.host.onWake(bot, wake),
});
composition.useRunner(bots);
const stopRecovery = startRecovery(composition.pool, bots);

const runner = await startWorker({
	connectionString: composition.connectionString,
	concurrency: composition.concurrency,
	crontab: CRONTAB,
	handlers: jobHandlers({ ran: (name) => void (counts[name] = (counts[name] ?? 0) + 1) }, bots, composition.actions, { connectors: composition.connectors }, composition.routines, composition.computers, composition.nudges, composition.deletion),
});
running = true;
void runner.promise.then(
	() => (running = false),
	(error: unknown) => {
		running = false;
		console.error("job runner stopped", error);
		process.exitCode = 1;
	},
);

const health = serve(
	{ fetch: createHealthApp({ running: () => running, jobsRun: () => ({ ...counts }) }).fetch, port: composition.healthPort, hostname: "0.0.0.0" },
	(info) => console.info(`bots-worker health on :${info.port}`),
);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
	if (stopping) return;
	stopping = true;
	console.info(`bots-worker: ${signal}, draining`);
	stopRecovery();
	await runner.stop(signal);
	await bots.drain();
	await new Promise<void>((resolve) => health.close(() => resolve()));
	await composition.close();
	process.exit(process.exitCode ?? 0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
