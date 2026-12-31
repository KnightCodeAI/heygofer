import type { Sql } from "@heygofer/ports";
import { expect, it } from "vitest";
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
	expect(await shownResult(sql, "a", "b", "act1", '{"ok":true}')).toEqual({ text: '{"ok":true}', readOn: "" });
	expect(rows.size).toBe(0);
});

it("cuts a long result with a line saying how to read on, and reads on to the end", async () => {
	const { sql } = metaSql();
	const full = `${"x".repeat(RESULT_SHOWN)}${"y".repeat(RESULT_SHOWN)}"next_page":"tok-9"`;
	const shown = await shownResult(sql, "a", "b", "act1", full);
	expect(shown.text).toBe("x".repeat(RESULT_SHOWN));
	expect(shown.readOn).toContain(`cut at character ${RESULT_SHOWN} of ${full.length}`);
	expect(shown.readOn).toContain('read_result with id "act1" and offset 40000');
	const second = await readKeptResult(sql, "b", "act1", RESULT_SHOWN);
	expect(second.text.startsWith("y".repeat(RESULT_SHOWN))).toBe(true);
	expect(second.text).toContain(`offset ${RESULT_SHOWN * 2}`);
	const last = await readKeptResult(sql, "b", "act1", RESULT_SHOWN * 2);
	expect(last.text).toBe('"next_page":"tok-9"\n…(end of the result.)');
});

it("says when a result is gone or the offset is past its end", async () => {
	const { sql } = metaSql();
	expect((await readKeptResult(sql, "b", "nope", 0)).isError).toBe(true);
	await shownResult(sql, "a", "b", "act1", "z".repeat(RESULT_SHOWN + 10), 1_000);
	expect((await readKeptResult(sql, "b", "act1", RESULT_SHOWN + 50, 2_000)).text).toContain("past its end");
	expect((await readKeptResult(sql, "b", "act1", 0, 1_000 + RESULT_KEEP_MS + 1)).text).toContain("no longer kept");
});

it("keeps only the newest five results of a bot", async () => {
	const { sql, rows } = metaSql();
	for (let index = 0; index < 7; index++)
		await shownResult(sql, "a", "b", `act${index}`, "z".repeat(RESULT_SHOWN + 1), 1_000 + index);
	expect([...rows.keys()].sort()).toEqual(["act2", "act3", "act4", "act5", "act6"].map((id) => `long_result:${id}`));
});
