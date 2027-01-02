import { testServerUrl } from "@heygofer/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiHarness, openApiHarness } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("the API test harness", () => {
	let harness: ApiHarness;
	const listening = async () =>
		(await harness.database.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'bots-fanout'")).rowCount;

	beforeAll(async () => {
		harness = await openApiHarness();
		await harness.start();
	}, 180_000);

	afterAll(() => harness?.close());

	it("runs a process that a test starts beside the one of the whole file", async () => {
		await harness.start();
		expect([harness.processes.length, await listening()]).toEqual([2, 2]);
	});

	it("ends that process and its database connections with the test, and keeps the one of the whole file", async () => {
		expect(harness.processes).toHaveLength(1);
		await expect.poll(listening, { timeout: 5_000 }).toBe(1);
	});
});
