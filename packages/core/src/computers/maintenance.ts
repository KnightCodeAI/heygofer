import type { ComputerProvider } from "./provider.ts";

export type MaintenanceKind = "stop" | "update" | "recover" | "reset";

export interface MaintenanceSteps {
	provider: ComputerProvider;
	id: string;
	running: boolean;
	save(): Promise<void>;
	wake?(): Promise<boolean>;
	emptying(): Promise<void>;
	restore(): Promise<void>;
	progress(step: string): void;
}

export async function runMaintenance(kind: MaintenanceKind, steps: MaintenanceSteps): Promise<void> {
	const { provider, id } = steps;
	switch (kind) {
		case "stop":
			if (steps.running) {
				steps.progress("Saving the workspace");
				await steps.save();
			}
			steps.progress("Stopping");
			await provider.stop(id);
			return;
		case "update":
			if (steps.running || (await steps.wake?.())) {
				steps.progress("Saving the workspace");
				await steps.save();
			}
			steps.progress("Rebuilding on the current image");
			await steps.emptying();
			await provider.destroy(id);
			await provider.provision(id);
			steps.progress("Restoring the workspace");
			await steps.restore();
			return;
		case "recover":
		case "reset":
			steps.progress(kind === "recover" ? "Recreating the computer" : "Discarding unsaved changes");
			await steps.emptying();
			await provider.destroy(id);
			await provider.provision(id);
			steps.progress("Restoring the last save");
			await steps.restore();
			return;
	}
}
