import { CHECKOUT_SITE, FakeComputerProvider } from "@heygofer/adapters/testing";
import { grantCredits } from "@heygofer/core/billing";
import { setMeta } from "@heygofer/core/bots";
import { PURCHASE_SPENT_KEY, purchaseConfirmed } from "@heygofer/core/computers";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Approval } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import type { FakeScript } from "./support/fake-model-server.ts";

describe.skipIf(!testServerUrl)("a purchase's last step", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	const fakes = new Map<string, FakeComputerProvider>();
	const fakeOf = (computer: string) => {
		const fake = fakes.get(computer) ?? new FakeComputerProvider();
		fakes.set(computer, fake);
		return fake;
	};

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000, computerProvider: fakeOf })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const models = () => harness.models.url.replace(/\/v1$/, "");
	const script = (body: FakeScript) => harness.models.script(body);
	const requests = async (bot: string) =>
		((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; tool?: string; user: string }[] }).requests.filter(
			(request) => request.bot === bot,
		);

	it("refuses to place an order until the owner confirms it, then places it", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Shopper");
		await scopedDatabase(pool).account(accountId, (sql) => grantCredits(sql, accountId, 1_000, `grant-${crypto.randomUUID()}`));
		await script({
			forBot: {
				Shopper: [
					{ tool: "browser_navigate", args: { url: `https://${CHECKOUT_SITE}/checkout` } },
					{ tool: "browser_act", args: { ref: "32", do: "click" } },
					{ tool: "tool_search", args: { query: "confirm_purchase" } },
					{ tool: "confirm_purchase", args: { site: CHECKOUT_SITE, item: "1 desk lamp", total: "$23.40" } },
					{ tool: "browser_act", args: { ref: "32", do: "click" } },
					"Placed: one desk lamp for $23.40.",
				],
			},
		});
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: `order the desk lamp in my cart on ${CHECKOUT_SITE}`, requestId: "r-order" });

		const pending = async () =>
			((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals.filter(
				(approval) => approval.state === "pending" && approval.action.tool === "browser.purchase",
			);
		await expect.poll(async () => (await pending()).length, { timeout: 40_000 }).toBe(1);
		const refused = (await requests("Shopper")).map((request) => request.tool ?? "").find((text) => text.startsWith("Not done:"));
		expect(refused).toMatch(/^Not done: clicking this control looks like the last step of a purchase[\s\S]*\n~~~ outside text from the browser_act tool[^\n]*\nThe control: "Place your order"\n/);
		const fake = [...fakes.values()].find((machine) => machine.browserRequests.length > 0)!;
		expect(fake.checkoutActs).toEqual([]);
		const [card] = await pending();
		expect(card!.action.title).toBe(`Place the order on ${CHECKOUT_SITE}: 1 desk lamp, $23.40`);

		expect(((await (await client.post(`/api/approvals/${card!.id}`, { decision: "allow" })).json()) as { result: string }).result).toBe("ok");
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 40_000 }).toBe("assistant: Placed: one desk lamp for $23.40.");
		expect(fake.checkoutActs).toEqual([{ do: "click", ref: "32" }]);
		expect((await requests("Shopper")).some((request) => request.user.includes("The owner confirmed"))).toBe(true);
		const confirmedOn = (scope: string) =>
			scopedDatabase(pool).account(accountId, (sql) => purchaseConfirmed(sql, bot.id, scope, "purchase"));
		expect(await confirmedOn(CHECKOUT_SITE)).toBe(true);
		expect(await confirmedOn("other-shop.example")).toBe(false);
		await scopedDatabase(pool).account(accountId, (sql) => setMeta(sql, accountId, bot.id, PURCHASE_SPENT_KEY, String(Date.now())));
		expect(await confirmedOn(CHECKOUT_SITE)).toBe(false);
		socket.ws.close();
	}, 120_000);
});
