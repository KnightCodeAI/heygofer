import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkCiTestCoverage, testWorkspaces } from "./ci-test-coverage.ts";

const root = join(import.meta.dirname, "..", "..");
const workflow = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
const workspaces = testWorkspaces();

test("current ci.yml covers every workspace with a test script on Linux and Windows", () => {
	assert.deepEqual(checkCiTestCoverage(workflow, workspaces), []);
});

test("sees a workspace that is listed by its own folder, and flags it when no job runs it", () => {
	assert.ok(workspaces.some((item) => item.dir === "infra"));
	const problems = checkCiTestCoverage(workflow.replaceAll(" --filter '@heygofer/infra'", ""), workspaces);
	assert.equal(problems.filter((line) => line.includes("@heygofer/infra")).length, 2, problems.join("\n"));
});

test("flags a workspace removed from Linux test-unit despite test-evals running bun run test", () => {
	const edited = workflow.replace("--filter '@heygofer/core' ", "");
	assert.notEqual(edited, workflow);
	const problems = checkCiTestCoverage(edited, workspaces);
	assert.ok(
		problems.some((line) => line.includes("Linux CI test-* jobs do not run @heygofer/core")),
		problems.join("\n"),
	);
});

test("flags a Windows test step gated by if: false", () => {
	const edited = workflow.replace("if: matrix.group == 'server'", "if: false");
	assert.notEqual(edited, workflow);
	const problems = checkCiTestCoverage(edited, workspaces);
	assert.ok(
		problems.some((line) => line.includes("Windows CI job does not run @heygofer/api")),
		problems.join("\n"),
	);
});

test("flags a Windows matrix group dropped from matrix.group", () => {
	const edited = workflow.replace("group: [unit, server]", "group: [unit]");
	assert.notEqual(edited, workflow);
	const problems = checkCiTestCoverage(edited, workspaces);
	assert.ok(
		problems.some((line) => line.includes("Windows CI job does not run @heygofer/evals")),
		problems.join("\n"),
	);
});

test("reports a missing windows job cleanly", () => {
	const edited = workflow.replace(/^  windows:\r?\n/m, "  win:\n");
	assert.notEqual(edited, workflow);
	const problems = checkCiTestCoverage(edited, workspaces);
	assert.deepEqual(problems, ["No `windows` job found in .github/workflows/ci.yml."]);
});
