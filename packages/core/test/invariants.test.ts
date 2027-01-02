import type { CapState, Grant } from "@heygofer/protocol";
import { describe, expect, it } from "vitest";
import type { ActionIntent } from "../src/actions/actions.ts";
import { withinGrant } from "../src/approvals/grants.ts";
import { verifyTicket } from "../src/auth/tickets.ts";
import { safeNext } from "../src/auth/util.ts";
import { capLimits } from "../src/account/cap-limits.ts";
import { blockingCap, capPeriods } from "../src/billing/caps.ts";
import { billingChanges, type StripeEvent } from "../src/billing/webhooks.ts";
import { issueScreenToken, verifyScreenToken } from "../src/computers/screens.ts";
import { panelToken, readPanelToken } from "../src/connectors/mcp-apps.ts";
import { redactSecrets } from "../src/memory/redact.ts";
import { parseCron, nextFire } from "../src/routines/schedule.ts";
import { webhookEventOf } from "../src/routines/webhook.ts";
import { authenticatorKey } from "../src/vault/authenticator.ts";

function random(seed: number) {
	let a = seed >>> 0;
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
	const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
	const pick = <T>(items: readonly T[]) => items[int(0, items.length - 1)]!;
	return { next, int, pick };
}

const MINUTE = 60_000;
const DAY = 86_400_000;

const event = (type: string, object: Record<string, unknown>): StripeEvent => ({
	id: `evt_${type}`,
	type,
	data: { object: { id: "ch_1", ...object } },
});

describe("safeNext: the result is a path on this origin", () => {
	const BASE = "https://bots.invalid";
	const holds = (next: string) => {
		const out = safeNext(next);
		expect(
			out.startsWith("/") && !out.startsWith("//") && !out.startsWith("/\\"),
			`${JSON.stringify(next)} -> ${out}`,
		).toBe(true);
		expect(new URL(out, BASE).origin, JSON.stringify(next)).toBe(BASE);
	};

	it("refuses dot segments that leave a leading //", () => {
		for (const next of ["/.//evil.example", "/x/..//evil.example", "/%2e//evil.example", "/./\\evil.example"]) {
			expect(safeNext(next), next).toBe("/");
		}
		expect(safeNext("/bots/./b1")).toBe("/bots/b1");
	});

	it("holds for every input of up to four tokens after the leading slash", () => {
		const tokens = ["/", "\\", ".", "..", "%2e", "\t", "e", "?", "#", "@", ":"];
		let frontier = ["/"];
		for (let length = 0; length <= 4; length++) {
			for (const next of frontier) holds(next);
			frontier = frontier.flatMap((prefix) => tokens.map((token) => prefix + token));
		}
	});
});

describe("cron parsing", () => {
	const weekdays = (field: string) => [...parseCron(`0 9 * * ${field}`).weekday].sort();

	it("reads 7 as Sunday inside ranges and steps", () => {
		expect(weekdays("5-7")).toEqual([0, 5, 6]);
		expect(weekdays("fri-sun")).toEqual([0, 5, 6]);
		expect(weekdays("7")).toEqual([0]);
		expect(weekdays("1-7/2")).toEqual([0, 1, 3, 5]);
		expect(weekdays("*")).toEqual([0, 1, 2, 3, 4, 5, 6]);
	});

	it("keeps every weekday within 0..6, for every range a-b and step", () => {
		for (let a = 0; a <= 7; a++)
			for (let b = a; b <= 7; b++)
				for (let step = 1; step <= 8; step++)
					for (const day of parseCron(`0 0 * * ${a}-${b}/${step}`).weekday) expect(day >= 0 && day <= 6).toBe(true);
	});

	it("refuses values that are not digits or names", () => {
		for (const field of [",", "1,", "1e1", "0x1", "+1", "1.0", "-"])
			expect(() => parseCron(`0 ${field} * * *`), field).toThrow();
	});

	it("refuses exactly the month and day pairs that never come (every pair)", () => {
		const days = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
		for (let month = 1; month <= 12; month++)
			for (let day = 1; day <= 31; day++) {
				const parse = () => parseCron(`0 0 ${day} ${month} *`);
				if (day > days[month - 1]!) expect(parse, `${day} ${month}`).toThrow(/never fires/);
				else expect(parse, `${day} ${month}`).not.toThrow();
			}
		expect(() => parseCron("0 0 31 2,3 *")).not.toThrow();
		expect(() => parseCron("0 0 31 2 1")).not.toThrow();
	});

	it("combines the day fields as Vixie cron does: OR only when neither starts with *", () => {
		expect(parseCron("0 0 1,15 * 1").dayOr).toBe(true);
		expect(parseCron("0 0 */2 * 1").dayOr).toBe(false);
		expect(parseCron("0 0 1 * */2").dayOr).toBe(false);
		expect(parseCron("0 0 * * 1").dayOr).toBe(false);
	});
});

describe("nextFire", () => {
	function bruteUtc(expression: string, after: number, horizon: number): number | undefined {
		const cron = parseCron(expression);
		const fields = expression.split(" ");
		const dayOr = !fields[2]!.startsWith("*") && !fields[4]!.startsWith("*");
		for (let time = Math.floor(after / MINUTE) * MINUTE + MINUTE; time <= after + horizon; time += MINUTE) {
			const d = new Date(time);
			const day = cron.day.has(d.getUTCDate());
			const weekday = cron.weekday.has(d.getUTCDay());
			if (!cron.month.has(d.getUTCMonth() + 1) || !(dayOr ? day || weekday : day && weekday)) {
				time = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - MINUTE;
				continue;
			}
			if (cron.minute.has(d.getUTCMinutes()) && cron.hour.has(d.getUTCHours())) return time;
		}
		return undefined;
	}

	it("returns the first matching minute strictly after `after` (UTC, against the oracle)", () => {
		const r = random(1);
		for (let i = 0; i < 60; i++) {
			const minute = r.pick(["*", "0", "*/15", `${r.int(0, 59)}`, `${r.int(0, 29)}-${r.int(30, 59)}`]);
			const hour = r.pick(["*", `${r.int(0, 23)}`, `${r.int(0, 11)},${r.int(12, 23)}`, "*/6"]);
			const day = r.pick(["*", "*", `${r.int(1, 28)}`, `1-${r.int(1, 15)}`, `*/${r.int(2, 5)}`, "29,31"]);
			const month = r.pick(["*", "*", `${r.int(1, 12)}`, "2", "1,7"]);
			const weekday = r.pick(["*", "*", `${r.int(0, 6)}`, "1-5", "5-7", "*/2"]);
			const expression = `${minute} ${hour} ${day} ${month} ${weekday}`;
			try {
				parseCron(expression);
			} catch {
				continue;
			}
			const after = Date.UTC(2026, 0, 1) + r.int(0, 365) * DAY + r.int(0, DAY - 1);
			const expected = bruteUtc(expression, after, (8 * 365 + 3) * DAY);
			const actual = nextFire(expression, "UTC", after);
			expect(actual, `${expression} after ${new Date(after).toISOString()}`).toBe(expected);
			if (actual !== undefined) expect(actual > after && actual % MINUTE === 0).toBe(true);
		}
	}, 60_000);

	it("finds a leap day more than a year away", () => {
		expect(nextFire("0 9 29 2 *", "UTC", Date.UTC(2026, 11, 6))).toBe(Date.UTC(2028, 1, 29, 9));
		expect(nextFire("0 9 29 2 *", "UTC", Date.UTC(2096, 2, 1))).toBe(Date.UTC(2104, 1, 29, 9));
	});

	it("fires a skipped midnight just after the jump, where the clocks go from 24:00 to 01:00", () => {
		// Chile starts daylight saving on Sunday 2026-09-06: 00:00 (-04) becomes 01:00 (-03), at 04:00 UTC.
		expect(nextFire("0 0 * * *", "America/Santiago", Date.UTC(2026, 8, 5, 12))).toBe(Date.UTC(2026, 8, 6, 4));
		expect(nextFire("30 0 * * 0", "America/Santiago", Date.UTC(2026, 8, 5, 12))).toBe(Date.UTC(2026, 8, 6, 4));
	});

	it("never fires the same wall-clock minute twice, across a year of transitions in several zones", () => {
		const wall = (time: number, timeZone: string) =>
			new Intl.DateTimeFormat("en-CA", {
				timeZone,
				hourCycle: "h23",
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
			}).format(time);
		for (const timeZone of ["America/New_York", "Europe/London", "America/Santiago", "Australia/Lord_Howe"])
			for (const expression of ["30 1 * * *", "0 2 * * *", "15,45 0-3 * * *"]) {
				const seen = new Set<string>();
				let time = Date.UTC(2026, 0, 1);
				for (let i = 0; i < 400; i++) {
					const next = nextFire(expression, timeZone, time);
					if (next === undefined) break;
					expect(next > time).toBe(true);
					const label = wall(next, timeZone);
					expect(seen.has(label), `${timeZone} ${expression} ${label}`).toBe(false);
					seen.add(label);
					time = next;
				}
			}
	}, 60_000);
});

describe("usage caps", () => {
	it("keeps only finite, positive limits, after rounding", () => {
		const r = random(2);
		const values = [0, -1, 0.004, 0.005, 0.4, 0.5, 1e307, Infinity, NaN, -0, 1e-9, 12.345, 999_999.999];
		for (let i = 0; i < 500; i++) {
			const pick = () => (r.next() < 0.7 ? r.pick(values) : (r.next() - 0.2) * 10 ** r.int(-3, 8));
			const out = capLimits({ dailyUsd: pick(), monthlyUsd: pick(), dailyTokens: pick(), monthlyTokens: pick() });
			for (const [field, value] of Object.entries(out)) {
				expect(Number.isFinite(value) && value > 0, `${field}=${value}`).toBe(true);
				if (field.endsWith("Tokens")) expect(Number.isInteger(value)).toBe(true);
				else expect(Math.round(value * 100) / 100).toBe(value);
			}
		}
		expect(capLimits({ dailyUsd: 0.004, dailyTokens: 0.4, monthlyUsd: 1e307 })).toEqual({});
	});

	it("puts `now` inside its UTC day and month, whose ends follow their starts", () => {
		const r = random(3);
		const edges = [Date.UTC(2026, 11, 31, 23, 59, 59, 999), Date.UTC(2027, 0, 1), Date.UTC(2028, 1, 29, 12), 0];
		for (let i = 0; i < 2000; i++) {
			const now = i < edges.length ? edges[i]! : r.int(0, Date.UTC(2100, 0, 1));
			const p = capPeriods(now);
			expect(p.month <= p.day && p.day <= now && now < p.dayEnd && p.dayEnd <= p.monthEnd).toBe(true);
			expect([28, 29, 30, 31]).toContain((p.monthEnd - p.month) / DAY);
			expect(new Date(p.monthEnd).getUTCDate()).toBe(1);
		}
	});

	it("blocks on the reached cap that resets last, and on nothing when none is reached", () => {
		const r = random(4);
		for (let i = 0; i < 500; i++) {
			const states = Array.from({ length: r.int(0, 6) }, (_, id) => ({
				id: String(id),
				reached: r.next() < 0.5,
				resetsAt: r.int(0, 5),
			})) as unknown as CapState[];
			const blocking = blockingCap(states);
			const reached = states.filter((state) => state.reached);
			if (!reached.length) expect(blocking).toBeUndefined();
			else {
				expect(blocking?.reached).toBe(true);
				expect(blocking!.resetsAt).toBe(Math.max(...reached.map((state) => state.resetsAt)));
			}
		}
	});
});

describe("refunds", () => {
	it("carry what the payment credited, as its checkout computed it", async () => {
		const r = random(8);
		for (let i = 0; i < 200; i++) {
			const amount = r.int(500, 100_000);
			const fee = r.int(0, Math.floor(amount / 10));
			const fees = {
				fee: async (intent: string) => (intent === "pi_1" ? fee : 0),
				charge: () => Promise.reject(new Error("the event carries the charge")),
			};
			const checkout = await billingChanges(
				event("checkout.session.completed", {
					metadata: { account: "a", kind: "topup" },
					payment_status: "paid",
					amount_total: amount,
					payment_intent: "pi_1",
				}),
				fees,
			);
			const refund = await billingChanges(
				event("charge.refunded", {
					amount,
					amount_refunded: r.int(1, amount),
					payment_intent: "pi_1",
					metadata: { account: "a" },
				}),
				fees,
			);
			const granted = checkout!.changes.find((change) => change.type === "grant");
			const refunded = refund!.changes[0]!;
			if (refunded.type !== "refund") throw new Error("not a refund");
			expect(refunded.amount).toBe(amount);
			expect(refunded.credited).toBe(granted?.type === "grant" ? granted.cents : 0);
		}
	});
});

describe("signed tokens: one kind never verifies as another under the same secret", () => {
	const SECRET = "s".repeat(32);
	const noDatabase = new Proxy({}, { get: () => () => Promise.reject(new Error("the signature check comes first")) });

	it("holds for every pair of the three kinds", async () => {
		const tokens = {
			screen: (await issueScreenToken(SECRET, { accountId: "a", botId: "b", sessionId: "s" } as never)).token,
			panel: await panelToken(SECRET, "a", "f".repeat(64)),
		};
		expect(await verifyScreenToken(SECRET, tokens.screen)).toBeDefined();
		expect(await readPanelToken(SECRET, tokens.panel)).toBeDefined();
		for (const [kind, token] of Object.entries(tokens)) {
			if (kind !== "screen") expect(await verifyScreenToken(SECRET, token), kind).toBeUndefined();
			if (kind !== "panel") expect(await readPanelToken(SECRET, token), kind).toBeUndefined();
			expect(await verifyTicket(SECRET, noDatabase as never, token), kind).toBeUndefined();
		}
	});
});

describe("standing grants", () => {
	it("allow no more as use grows, and nothing without a target (every case over a small domain)", () => {
		const patterns = ["*", "owner/*", "owner/repo", "OWNER/REPO ", "other/*"];
		const targets = [undefined, "owner/repo", "Owner/Repo", "owner/other", "other/x", ""];
		const limits = [undefined, 0, 1, 2];
		for (const pattern of patterns)
			for (const target of targets)
				for (const perDay of limits)
					for (const perRun of limits) {
						const grant = {
							actions: ["email.send"],
							targets: [pattern],
							limits: { perDay, perRun },
						} as unknown as Grant;
						const intent = { tool: "email.send", title: "", target, args: {} } as ActionIntent;
						for (let day = 0; day <= 3; day++)
							for (let run = 0; run <= 3; run++) {
								const allowed = withinGrant(grant, intent, { day, run });
								if (target === undefined) expect(allowed).toBe(false);
								if (allowed && day > 0) expect(withinGrant(grant, intent, { day: day - 1, run })).toBe(true);
								if (allowed && run > 0) expect(withinGrant(grant, intent, { day, run: run - 1 })).toBe(true);
								expect(withinGrant(grant, { ...intent, tool: "email.delete" }, { day, run })).toBe(false);
							}
					}
	});
});

describe("redactSecrets", () => {
	const SECRETS = [
		"sk-ant-abcdefghijklmnopqrstu",
		"ghp_abcdefghijklmnopqrstuvwxyz",
		"AKIAABCDEFGHIJKLMNOP",
		"xoxb-1234567890-abcdef",
		"4111 1111 1111 1111",
		"eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl",
	];
	const GLUE = [
		" ",
		"\n",
		"password: ",
		" token=",
		"?key=",
		"&token=",
		" https://u:",
		"@h ",
		"x ",
		'"',
		", ",
		"_old ",
		" DB_PASSWORD=",
		' STRIPE_KEY: "',
	];

	it("removes every known secret and is idempotent, on random mixes of secrets and text", () => {
		const r = random(5);
		for (let i = 0; i < 3000; i++) {
			const parts = Array.from({ length: r.int(1, 6) }, (_, k) => (k % 2 ? r.pick(GLUE) : r.pick(SECRETS)));
			const text = parts.join("");
			const once = redactSecrets(text);
			for (const secret of SECRETS) expect(once.includes(secret), JSON.stringify(text)).toBe(false);
			expect(redactSecrets(once), JSON.stringify(text)).toBe(once);
		}
	});

	it("keeps JSON whole at any depth, on random texts that end in a name with or without its own quotes", () => {
		const r = random(7);
		const names = ["DB_PASSWORD", "stripe_key", "user_token"];
		const text = () => {
			const quote = r.pick(["", "", "'", '"']);
			const name = `${quote}${r.pick(names)}${quote}${r.pick([":", "=", ": "])}`;
			return `${r.pick(["", "  ", "Enter ", "x\n", "it's "])}${name}${r.pick(["", "", "", "abc", '"a b"', "'a b'", "\\"])}`;
		};
		const build = (depth: number): unknown => {
			if (depth === 0 || r.next() < 0.4) return text();
			if (r.next() < 0.3) return JSON.stringify(build(depth - 1));
			if (r.next() < 0.5) return Array.from({ length: r.int(1, 3) }, () => build(depth - 1));
			return Object.fromEntries(
				[r.pick([...names, "n", text()]), "m"].map((key) => [key, r.next() < 0.2 ? 1 : build(depth - 1)]),
			);
		};
		const whole = (given: unknown, kept: unknown): boolean => {
			if (typeof given === "string") {
				if (!/^[[{]/.test(given) || kept === "[redacted]") return true;
				return whole(JSON.parse(given), JSON.parse(String(kept)));
			}
			const parts = typeof given === "object" ? Object.values(given!) : [];
			return parts.every((part, index) => whole(part, Object.values(kept as object)[index]));
		};
		for (let i = 0; i < 3000; i++) {
			const given = { a: build(3), b: text() };
			const json = JSON.stringify(given, null, r.pick([0, 2]));
			expect(() => whole(given, JSON.parse(redactSecrets(json))), json).not.toThrow();
		}
	});
});

describe("webhook bodies", () => {
	it("give the filters at most 300 values, none deeper than eight levels", () => {
		const r = random(6);
		let budget = 0;
		const build = (depth: number): unknown =>
			depth > 12 || ++budget > 3000 || r.next() < 0.25
				? r.pick([1, "x", null, true])
				: r.next() < 0.5
					? Array.from({ length: r.int(0, 12) }, () => build(depth + 1))
					: Object.fromEntries(Array.from({ length: r.int(0, 12) }, (_, k) => [`k${k}`, build(depth + 1)]));
		for (let i = 0; i < 200; i++) {
			budget = 0;
			const event = webhookEventOf({ id: "wh_1", body: JSON.stringify({ root: build(0) }) });
			const paths = Object.keys(event.fields).filter((key) => key.startsWith("f:"));
			expect(paths.length).toBeLessThanOrEqual(300);
			for (const path of paths) expect(path.slice(2).split(".").length).toBeLessThanOrEqual(8);
		}
	});
});

describe("authenticator keys", () => {
	const encode = (bytes: Uint8Array) => {
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
		let bits = 0;
		let value = 0;
		let out = "";
		for (const byte of bytes) {
			value = (value << 8) | byte;
			bits += 8;
			while (bits >= 5) {
				out += alphabet[(value >>> (bits - 5)) & 31];
				bits -= 5;
			}
			value &= (1 << bits) - 1;
		}
		return bits > 0 ? out + alphabet[(value << (5 - bits)) & 31] : out;
	};

	it("decode base32 to exactly the bytes encoded, for every length from 80 bits to 160 bytes", () => {
		const r = random(7);
		for (let length = 10; length <= 160; length++)
			for (let i = 0; i < 4; i++) {
				const bytes = Uint8Array.from({ length }, () => r.int(0, 255));
				const key = authenticatorKey(`otpauth://totp/x?secret=${encode(bytes)}`);
				expect(key?.secret, `length ${length}`).toEqual(bytes);
			}
	});
});
