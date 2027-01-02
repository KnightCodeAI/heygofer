import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["test/**/*.test.ts"],
		hookTimeout: 120_000,
		testTimeout: 60_000,
		expect: { poll: { timeout: 10_000 } },
		maxWorkers: 4,
	},
});
