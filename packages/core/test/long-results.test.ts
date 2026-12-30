import type { Sql } from "@heygofer/ports";
import { expect, it } from "vitest";
import { fenceOutsideResult } from "../src/agent/outside-results.ts";
import { resultOutput } from "../src/connectors/long-results.ts";
import { readKeptResult, RESULT_KEEP_MS, RESULT_SHOWN, shownResult } from "../src/connectors/index.ts";

function metaSql(): { sql: Sql; rows: Map<string, string> } {
	const rows = new Map<string, string>();
	const sql = {
		query: async (text: string, params: unknown[]) => {
			if (text.startsWith("INSERT")) {
				rows.set(params[2] as string, params[3] as string);
				return { rows: [] };
			}
			if (text.includes("LIKE"))
				return {
					rows: [...rows].filter(([key]) => key.startsWith("long_result:")).map(([key, value]) => ({ key, value })),
				};
			if (text.startsWith("DELETE")) {
				rows.delete(params[1] as string);
				return { rows: [] };
			}
			const value = rows.get(params[1] as string);
			return { rows: value === undefined ? [] : [{ value }] };
		},
	} as unknown as Sql;
	return { sql, rows };
}

it("leaves a short result whole and keeps nothing", async () => {
	const { sql, rows } = metaSql();
	expect(await shownResult(sql, "a", "b", "act1", '{"ok":true}')).toEqual({ text: '{"ok":true}' });
	expect(rows.size).toBe(0);
});

it("cuts a long result with a line saying how to read on, and reads on to the end", async () => {
	const { sql } = metaSql();
	const full = `${"x".repeat(RESULT_SHOWN)}${"y".repeat(RESULT_SHOWN)}"next_page":"tok-9"`;
	const shown = await shownResult(sql, "a", "b", "act1", full);
	expect(shown.text).toBe("x".repeat(RESULT_SHOWN));
	expect(shown.told).toContain(`cut at character ${RESULT_SHOWN} of ${full.length}`);
	expect(shown.told).toContain('read_result with id "act1" and offset 40000');
	const second = await readKeptResult(sql, "b", "act1", RESULT_SHOWN);
	expect(second.text).toBe("y".repeat(RESULT_SHOWN));
	expect(second.told).toContain(`offset ${RESULT_SHOWN * 2}`);
	const last = await readKeptResult(sql, "b", "act1", RESULT_SHOWN * 2);
	expect(last).toEqual({ text: '"next_page":"tok-9"', told: "…(end of the result.)" });
});

it("says when a result is gone or the offset is past its end", async () => {
	const { sql } = metaSql();
	expect((await readKeptResult(sql, "b", "nope", 0)).isError).toBe(true);
	await shownResult(sql, "a", "b", "act1", "z".repeat(RESULT_SHOWN + 10), 1_000);
	expect((await readKeptResult(sql, "b", "act1", RESULT_SHOWN + 50, 2_000)).text).toContain("past its end");
	expect((await readKeptResult(sql, "b", "act1", 0, 1_000 + RESULT_KEEP_MS + 1)).text).toContain("no longer kept");
});

it("counts what the fence adds, so the offset it names is where the bot stopped seeing", async () => {
	const { sql } = metaSql();
	const full = `${"~".repeat(60_000)}${"\ud800".repeat(23_000)}the end`;
	const shown = await shownResult(sql, "a", "b", "act1", full);
	const parts = [shown.text];
	for (let at = shown.text.length; at < full.length; at += parts.at(-1)!.length)
		parts.push((await readKeptResult(sql, "b", "act1", at)).text);
	expect(parts.join("")).toBe(full);
	for (const part of parts) {
		const seen = fenceOutsideResult({ name: "read_result", arguments: {} } as never, resultOutput({ text: part }));
		expect((seen.output![0] as { text: string }).text).not.toContain("left out)");
	}
});

it("keeps only the newest five results of a bot", async () => {
	const { sql, rows } = metaSql();
	for (let index = 0; index < 7; index++)
		await shownResult(sql, "a", "b", `act${index}`, "z".repeat(RESULT_SHOWN + 1), 1_000 + index);
	expect([...rows.keys()].sort()).toEqual(["act2", "act3", "act4", "act5", "act6"].map((id) => `long_result:${id}`));
});

it("cuts text in any script and of any line length where the engine still passes it on, and reads on without a gap", async () => {
	for (const full of ["\u0939\u093f\u0928 ".repeat(30_000), "\u{1f600}".repeat(30_000), "1\n".repeat(9_000)]) {
		const { sql } = metaSql();
		const shown = await shownResult(sql, "a", "b", "act1", full);
		const parts = [shown.text];
		while (parts.join("").length < full.length) {
			const at = parts.join("").length;
			const part = await readKeptResult(sql, "b", "act1", parts.length === 1 ? undefined : at);
			parts.push(part.text);
		}
		expect(parts.join("")).toBe(full);
		for (const part of parts) {
			expect(Buffer.byteLength(part)).toBeLessThanOrEqual(46_000);
			expect(part.split("\n").length).toBeLessThanOrEqual(1_901);
			expect(part.isWellFormed()).toBe(true);
		}
	}
});
