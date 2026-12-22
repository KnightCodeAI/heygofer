import { build } from "esbuild";
import { bundleOptions } from "./bundle.ts";

const entries = [
	{ entry: "apps/api/src/main.ts", out: "apps/api/dist/main.js" },
	{ entry: "apps/worker/src/main.ts", out: "apps/worker/dist/main.js" },
	{ entry: "infra/src/migrate.ts", out: "infra/dist/migrate.js" },
	{ entry: "infra/src/change-key/main.ts", out: "infra/dist/change-key.js" },
	{ entry: "infra/src/supervisor/main.ts", out: "infra/dist/supervisor.js" },
	{ entry: "infra/src/e2b-template/main.ts", out: "infra/dist/e2b-template.js" },
];

for (const { entry, out } of entries) {
	await build({ ...bundleOptions, entryPoints: [entry], outfile: out });
	console.info(`built ${out}`);
}
