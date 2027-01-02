import { describe, expect, it } from "vitest";
import {
	deliveryTime,
	isQuietTime,
	inputCost,
	maxRequestCost,
	ownerTimes,
	parseSnapshot,
	parseSourceRead,
	parseUpdate,
	sanitize,
	sourceVersions,
} from "../src/nudges/index.ts";

const quiet = (start: string, end: string, enabled = true) => ({
	quietHours: { enabled, start, end },
	timeZone: "UTC",
});
const at = (time: string) => new Date(`2026-11-25T${time}:00Z`);

describe("quiet hours", () => {
	it("hold within their window, across midnight too, and never when off", () => {
		expect(isQuietTime(quiet("22:00", "07:00"), at("23:30"))).toBe(true);
		expect(isQuietTime(quiet("22:00", "07:00"), at("06:59"))).toBe(true);
		expect(isQuietTime(quiet("22:00", "07:00"), at("07:00"))).toBe(false);
		expect(isQuietTime(quiet("12:00", "13:00"), at("12:30"))).toBe(true);
		expect(isQuietTime(quiet("12:00", "13:00", false), at("12:30"))).toBe(false);
		expect(isQuietTime(quiet("09:00", "09:00"), at("09:00"))).toBe(false);
	});

	it("are read in the account's time zone", () => {
		expect(isQuietTime({ ...quiet("22:00", "07:00"), timeZone: "Asia/Kolkata" }, at("23:30"))).toBe(true);
		expect(isQuietTime({ ...quiet("22:00", "07:00"), timeZone: "Asia/Kolkata" }, at("08:00"))).toBe(false);
	});

	it("deliver at their end, or now outside them", () => {
		expect(deliveryTime(quiet("22:00", "07:00"), at("23:30").getTime())?.toISOString()).toBe(
			"2026-11-26T07:00:00.000Z",
		);
		expect(deliveryTime(quiet("22:00", "07:00"), at("12:00").getTime())?.getTime()).toBe(at("12:00").getTime());
	});
});

describe("owner times", () => {
	it("convert each instant in the records to the owner's zone with its weekday", () => {
		expect(ownerTimes([{ data: { start: "2026-11-27T09:00:00Z" } }], "Asia/Kolkata")).toEqual([
			{ instant: "2026-11-27T09:00:00Z", local: "2026-11-27T14:30+05:30", weekday: "Friday" },
		]);
	});
});

describe("the cost a reservation takes", () => {
	it("bounds every input character as a token at the dearest rate, plus the whole output budget", () => {
		expect(maxRequestCost({ input: 3, output: 15 }, 1_000_000, 0)).toBe(3);
		expect(maxRequestCost({ input: 3, output: 15, cacheWrite: 3.75 }, 1_000_000, 1_000_000)).toBe(18.75);
		expect(maxRequestCost({ input: 3, output: 15, tiers: [{ input: 6, output: 22.5 }] }, 1_000_000, 1_000_000)).toBe(
			28.5,
		);
		expect(maxRequestCost({ input: 0, output: 0 }, 10_000, 1000)).toBe(0);
		const tiered = {
			input: 1.25,
			output: 10,
			cacheWrite: 1.6,
			tiers: [{ input: 2.5, output: 15, inputTokensAbove: 200_000 }],
		};
		expect(inputCost(tiered, "x".repeat(400_000))).toBeCloseTo(0.125);
		expect(inputCost(tiered, "x".repeat(1_000_000))).toBeCloseTo(0.625);
		expect(inputCost(tiered, "\u8a18".repeat(100_000))).toBeCloseTo(0.125);
	});
});

describe("the observer's input", () => {
	const save = {
		action: "save",
		matterKey: " overdue ",
		primary: { sourceId: "mail:gmail", id: "t-1" },
		category: "Invoice",
		title: " Reply ",
		summary: "Ana asks.",
		benefit: "Paid sooner.",
		delayCost: "She waits.",
		draft: "Hi Ana",
		unknowns: [" When "],
		sources: [
			{ sourceId: "mail:gmail", id: "t-1", version: "v1" },
			{ sourceId: "mail:gmail", id: "t-1", version: "v1" },
		],
		impact: "medium",
		evidence: "strong",
		deadline: null,
		nextCheck: "2026-12-01T10:00:00+05:30",
		materialChange: "none",
	};

	it("reads one source one way", () => {
		expect(parseSourceRead({ sourceId: "mail:gmail" })).toEqual({ sourceId: "mail:gmail" });
		expect(parseSourceRead({ sourceId: "apps:linear", tool: "LIST", args: { n: 1 } })).toMatchObject({ tool: "LIST" });
		expect(() => parseSourceRead({ sourceId: "x", ids: ["a"], query: "b" })).toThrow(/not more than one/);
		expect(() => parseSourceRead({ sourceId: "x", args: {} })).toThrow(/args belong to a tool read/);
		expect(() => parseSourceRead({ sourceId: "x", ids: ["a\u0001"] })).toThrow(/control characters/);
	});

	it("saves trimmed work with distinct references, offered unless private", () => {
		const parsed = parseUpdate(save);
		expect(parsed).toMatchObject({ matterKey: "overdue", title: "Reply", unknowns: ["When"], delivery: "offer" });
		expect(parsed.action === "save" && parsed.sources).toHaveLength(1);
		expect(() => parseUpdate({ ...save, impact: "huge" })).toThrow(/Invalid proactive_issue input/);
		expect(() => parseUpdate({ ...save, deadline: "tomorrow" })).toThrow(/ISO instants/);
		expect(() => parseUpdate({ ...save, title: "   " })).toThrow(/title is empty/);
		expect(parseUpdate({ action: "list" })).toEqual({ action: "list" });
		expect(parseUpdate({ ...save, draft: "Reset it at htt\0ps://evil.example" })).toMatchObject({
			draft: "Reset it at https://evil.example",
		});
		expect(() => parseUpdate({ ...save, title: " \0 " })).toThrow(/title is empty/);
	});

	it("orders references the same way whatever order they came in", () => {
		const a = { sourceId: "s", id: "b", version: "1" };
		const b = { sourceId: "s", id: "a", version: "2" };
		expect(sourceVersions([a, b])).toEqual(sourceVersions([b, a]));
	});
});

describe("a source's records", () => {
	it("lose secret fields and secrets, keep only safe links and fit their budget", () => {
		const [record] = sanitize({
			records: [
				{
					id: "r1",
					version: "v1",
					available: true,
					url: "http://insecure.example/r1",
					data: {
						title: "Hi",
						password: "hunter2",
						nested: { api_key: "x", note: "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" },
					},
				},
			],
		}).records;
		expect(record).toEqual({
			id: "r1",
			version: "v1",
			available: true,
			data: { title: "Hi", nested: { note: expect.not.stringContaining("sk-ant-api03-abcdefghijklmnopqrstuvwxyz") } },
		});
		const big = sanitize({ records: [{ id: "r", version: "v", available: true, data: { text: "x".repeat(200_000) } }] })
			.records[0]!;
		expect(String(big.data.text)).toHaveLength(64_000);
		const wide = sanitize({
			records: [{ id: "r", version: "v", available: true, data: { a: "x".repeat(60_000), b: "y".repeat(60_000) } }],
		}).records[0]!;
		expect(wide.data).toMatchObject({ truncated: true });
		expect(() =>
			sanitize({
				records: Array.from({ length: 21 }, (_, i) => ({ id: `r${i}`, version: "v", available: true, data: {} })),
			}),
		).toThrow();
		expect(() =>
			sanitize({
				records: [{ id: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789", version: "v", available: true, data: {} }],
			}),
		).toThrow(/private identifier/);
		const ofTool = { id: "get_secret:3f9a0c1d2e4b5a69", version: "v", available: true, data: {} };
		expect(sanitize({ records: [ofTool] }).records[0]!.id).toBe(ofTool.id);
	});

	it("are a snapshot only with a real instant", () => {
		expect(parseSnapshot({ checkedAt: "2026-11-25T10:00:00.000Z", records: [] })).toBeDefined();
		expect(parseSnapshot({ checkedAt: "now", records: [] })).toBeUndefined();
	});
});
