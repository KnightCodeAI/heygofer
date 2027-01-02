import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		testTimeout: 30_000,
		expect: { poll: { timeout: 10_000 } },
		include: ["test/**/*.test.ts"],
		hookTimeout: 60_000,
		reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["default"],
	},
});
