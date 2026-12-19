import { expect, it } from "vitest";
import { runMaintenance } from "../src/computers/maintenance.ts";
import type { ComputerProvider } from "../src/computers/provider.ts";

function steps(options: { running: boolean; wake?: boolean }) {
	const did: string[] = [];
	const provider = {
		destroy: async () => void did.push("destroy"),
		provision: async () => void did.push("provision"),
	} as unknown as ComputerProvider;
	return {
		did,
		steps: {
			provider,
			id: "account",
			running: options.running,
			save: async () => void did.push("save"),
			emptying: async () => void did.push("emptying"),
			restore: async () => void did.push("restore"),
			progress: () => undefined,
			...(options.wake === undefined
				? {}
				: {
						wake: async () => {
							did.push("wake");
							return options.wake!;
						},
					}),
		},
	};
}

it("wakes and saves a sleeping machine that kept its memory before rebuilding it", async () => {
	const update = steps({ running: false, wake: true });
	await runMaintenance("update", update.steps);
	expect(update.did).toEqual(["wake", "save", "emptying", "destroy", "provision", "restore"]);
});

it("rebuilds without a save when nothing is asleep to wake", async () => {
	const update = steps({ running: false, wake: false });
	await runMaintenance("update", update.steps);
	expect(update.did).toEqual(["wake", "emptying", "destroy", "provision", "restore"]);
});

it("saves a running machine without waking anything", async () => {
	const update = steps({ running: true, wake: true });
	await runMaintenance("update", update.steps);
	expect(update.did).toEqual(["save", "emptying", "destroy", "provision", "restore"]);
});

it("never wakes a machine to save it for Reset or Recover, which discard on purpose", async () => {
	for (const kind of ["reset", "recover"] as const) {
		const job = steps({ running: false, wake: true });
		await runMaintenance(kind, job.steps);
		expect(job.did).toEqual(["emptying", "destroy", "provision", "restore"]);
	}
});
