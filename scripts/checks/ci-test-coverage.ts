import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(import.meta.dirname, "..", "..");

export interface WorkspacePackage {
	name: string;
	dir: string;
}

export function testWorkspaces(repoRoot = root): WorkspacePackage[] {
	const found: WorkspacePackage[] = [];
	const { workspaces } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { workspaces: string[] };
	const dirs = workspaces
		.filter((pattern) => !pattern.startsWith("vendor/"))
		.flatMap((pattern) => {
			if (!pattern.endsWith("/*")) return [pattern];
			const group = pattern.slice(0, -2);
			return readdirSync(join(repoRoot, group), { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => `${group}/${entry.name}`);
		});
	for (const dir of dirs) {
		const manifestPath = join(repoRoot, dir, "package.json");
		if (!existsSync(manifestPath)) continue;
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			name?: string;
			scripts?: Record<string, string>;
		};
		if (manifest.name && manifest.scripts?.test?.trim()) found.push({ name: manifest.name, dir });
	}
	return found.sort((a, b) => a.name.localeCompare(b.name));
}

function parseJobs(workflow: string): Map<string, string> {
	const jobs = new Map<string, string>();
	const jobsSection = workflow.split(/^jobs:\r?\n/m)[1];
	if (!jobsSection) return jobs;
	const lines = jobsSection.split(/\r?\n/);
	let current: string | undefined;
	let buffer: string[] = [];
	for (const line of lines) {
		const match = /^ {2}([a-zA-Z0-9_-]+):\s*$/.exec(line);
		if (match) {
			if (current) jobs.set(current, buffer.join("\n"));
			current = match[1];
			buffer = [];
		} else if (current) {
			buffer.push(line);
		}
	}
	if (current) jobs.set(current, buffer.join("\n"));
	return jobs;
}

function matrixGroups(jobBody: string): Set<string> {
	const header = jobBody.split(/^\s*steps:\s*$/m)[0] ?? "";
	const match = /^\s*group:\s*\[([^\]]+)\]/m.exec(header);
	if (!match) return new Set();
	return new Set(
		match[1]!
			.split(",")
			.map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
			.filter(Boolean),
	);
}

function stepEnabled(step: string, groups: Set<string>): boolean {
	const condition = /^\s*if:\s*(.+?)\s*$/m.exec(step)?.[1];
	if (!condition) return true;
	const match = /^matrix\.group\s*==\s*['"]([a-zA-Z0-9_-]+)['"]$/.exec(condition);
	return Boolean(match && groups.has(match[1]!));
}

function coveredByJob(body: string, byDir: Map<string, string>, allNames: Set<string>): Set<string> {
	const covered = new Set<string>();
	const groups = matrixGroups(body);
	const stepsSection = body.split(/^\s*steps:\s*$/m)[1] ?? "";
	for (const step of stepsSection.split(/^\s*-\s+name:/m).slice(1)) {
		if (!stepEnabled(step, groups)) continue;
		if (!/\b(?:vitest|test)\b/.test(step)) continue;
		const dirs = [...step.matchAll(/working-directory:\s*(\S+)/g)].map((match) => match[1]!);
		if (dirs.length === 0 && /\bbun run test(?![\w:-])/.test(step)) {
			for (const name of allNames) covered.add(name);
		}
		for (const match of step.matchAll(/--filter\s+['"](@heygofer\/[^'"]+)['"]/g)) {
			covered.add(match[1]!);
		}
		for (const dir of dirs) {
			const pkg = byDir.get(dir);
			if (pkg) covered.add(pkg);
		}
	}
	return covered;
}

export function checkCiTestCoverage(workflow: string, workspaces: readonly WorkspacePackage[]): string[] {
	const byDir = new Map(workspaces.map((item) => [item.dir, item.name]));
	const expected = new Set(workspaces.map((item) => item.name));
	const jobs = parseJobs(workflow);

	const linuxCovered = new Set<string>();
	for (const [name, body] of jobs) {
		if (!name.startsWith("test-")) continue;
		for (const pkg of coveredByJob(body, byDir, expected)) linuxCovered.add(pkg);
	}

	const problems: string[] = [];
	for (const pkg of expected) {
		if (!linuxCovered.has(pkg)) {
			problems.push(`Linux CI test-* jobs do not run ${pkg}; add it to .github/workflows/ci.yml.`);
		}
	}
	for (const pkg of linuxCovered) {
		if (!expected.has(pkg)) {
			problems.push(`Linux CI test-* jobs reference ${pkg}, which has no workspace test script.`);
		}
	}

	const windowsBody = jobs.get("windows");
	if (windowsBody === undefined) {
		problems.push("No `windows` job found in .github/workflows/ci.yml.");
	} else {
		const windowsCovered = coveredByJob(windowsBody, byDir, expected);
		for (const pkg of expected) {
			if (!windowsCovered.has(pkg)) {
				problems.push(`Windows CI job does not run ${pkg}; add it to the windows job in .github/workflows/ci.yml.`);
			}
		}
		for (const pkg of windowsCovered) {
			if (!expected.has(pkg)) {
				problems.push(`Windows CI job references ${pkg}, which has no workspace test script.`);
			}
		}
	}

	return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const workspaces = testWorkspaces();
	const workflow = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
	const problems = checkCiTestCoverage(workflow, workspaces);
	if (problems.length > 0) {
		console.error(problems.join("\n"));
		process.exit(1);
	}
	console.log(`CI test coverage matches all ${workspaces.length} workspaces with test scripts (Linux and Windows).`);
}
