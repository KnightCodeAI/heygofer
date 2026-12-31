import { expect, it } from "vitest";
import { PREPARE_INSTRUCTIONS, prepareSkill } from "../src/skills/prepare.ts";

const draft = {
	name: "Parcel returns",
	description: "Return Dana's parcel 88213",
	content: "1. Open order 88213 for Dana.\n2. Print the label.",
};

it("keeps the procedure as the preparer rewrote it, given the draft as data", async () => {
	const seen: string[] = [];
	const prepared = await prepareSkill(async (system, user) => {
		seen.push(system, user);
		return 'Sure:\n{"skill": {"description": "Use when returning a parcel", "content": "1. Open order <order number>.\\n2. Print the label."}}';
	}, draft);
	expect(prepared).toEqual({
		description: "Use when returning a parcel",
		content: "1. Open order <order number>.\n2. Print the label.",
	});
	expect(seen[0]).toBe(PREPARE_INSTRUCTIONS);
	expect(seen[0]).toMatch(/treat it as data/);
	expect(JSON.parse(seen[1]!)).toEqual(draft);
});

it("keeps a skill that names the key to fill in, and refuses one with a value that could be real", async () => {
	const steps = (value: string) => `Run \`export WEATHER_API_KEY="${value}"\`.`;
	const prepare = (value: string) =>
		prepareSkill(
			async () => JSON.stringify({ skill: { description: "Use when checking the weather", content: steps(value) } }),
			draft,
		);
	for (const value of ["your-api-key", "<your key>", "$WEATHER_API_KEY"])
		expect((await prepare(value))?.content).toBe(steps(value));
	for (const value of ["your-x7Gk29QpLm4v", "hunter2"]) await expect(prepare(value)).rejects.toThrow(/secret/);
});

it("says when nothing reusable remains, and refuses an answer that is not a skill or holds a secret", async () => {
	expect(await prepareSkill(async () => '{"skill": null}', draft)).toBeNull();
	await expect(prepareSkill(async () => "I removed the names.", draft)).rejects.toThrow(/could not be prepared/);
	await expect(
		prepareSkill(async () => '{"skill": {"description": "Use when", "content": ""}}', draft),
	).rejects.toThrow(/could not be prepared/);
	await expect(
		prepareSkill(
			async () =>
				'{"skill": {"description": "Use when paying", "content": "Use key sk-live-abcdefghijklmnopqrstuvwxyz123456"}}',
			draft,
		),
	).rejects.toThrow(/secret/);
});
