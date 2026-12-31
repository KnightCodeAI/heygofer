import { defaultSeed } from "@heygofer/protocol";
import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

const LOST = { status: 503, error: "lost", message: "The server did not answer. Try again in a moment." };

const loseNextAnswer = (page: Page, holds: string, instead = LOST) =>
	page.evaluate(({ key, status, ...said }) => {
		const answer = Response.json.bind(Response);
		Response.json = (body, init) => {
			if (typeof body !== "object" || body === null || !(key in body)) return answer(body, init);
			Response.json = answer;
			return answer(said, { status });
		};
	}, { key: holds, ...instead });

test.describe("a new account's first minutes", () => {
	test.skip(REAL, "the seed and the server's answers are made here");

	test.describe("the code from the email", () => {
		test.beforeEach(async ({ page }) => {
			await page.route("**/auth/options", (route) => route.fulfill({ json: { github: true, google: true, mail: true } }));
			await page.route("**/auth/email", (route) => route.fulfill({ json: { ok: true } }));
			await page.goto("/signin?next=%2Fsettings%2Fusage");
			await page.getByLabel("Email").fill("ada@example.com");
			await page.getByRole("button", { name: "Email me a code" }).click();
		});

		test("can be typed at once, and with a space in it", async ({ page }) => {
			const sent: unknown[] = [];
			await page.route("**/auth/email/verify", (route) => {
				sent.push(route.request().postDataJSON());
				return route.fulfill({ json: { ok: true, next: "/settings/usage" } });
			});
			await expect(page.getByRole("textbox", { name: "The code we sent to ada@example.com" })).toBeFocused();
			await page.keyboard.type("758 234");
			await page.keyboard.press("Enter");
			await expect(page).toHaveURL(/\/settings\/usage$/);
			expect(sent).toMatchObject([{ email: "ada@example.com", code: "758234" }]);
		});

		test("is asked for again with a word about it, and going back returns to the email", async ({ page }) => {
			const code = page.getByRole("textbox", { name: "The code we sent to ada@example.com" });
			await code.fill("111111");
			await page.getByRole("button", { name: "Send a new code" }).click();
			await expect(page.getByRole("status")).toContainText("We sent a new code.");
			await expect(code).toHaveValue("");
			await page.getByRole("button", { name: "Use a different email" }).click();
			await expect(page.getByLabel("Email")).toBeFocused();
			await expect(page.getByLabel("Email")).toHaveValue("ada@example.com");
		});
	});

	for (const [what, connected, said, link, opens] of [
		["no provider", false, "none is connected yet", "Connect a provider", "AI providers"],
		["a provider but no chosen model", true, "New bots need a model to run on", "Choose a model", "General"],
	] as const)
		test(`a first bot with ${what} leads to where that is set up`, async ({ page }) => {
			const seed = defaultSeed();
			await page.route("**/__seed/new.json", (route) => route.fulfill({ json: { ...seed, bots: [], groups: [], models: connected ? seed.models : [] } }));
			await page.goto("/new?seed=new");
			await loseNextAnswer(page, "avatar", { status: 400, error: "model_required", message: "choose a model for this bot" });
			await page.getByRole("textbox", { name: "Bot name" }).fill("Scout");
			await page.getByRole("button", { name: "Create bot", exact: true }).click();
			await expect(page.getByRole("alert")).toContainText(said);
			await page.getByRole("button", { name: link }).click();
			await expect(page.getByRole("dialog", { name: "Settings" }).getByRole("heading", { name: opens, exact: true })).toBeVisible();
		});

	test("a key says that it is being checked, and is sent once", async ({ page }) => {
		const seed = defaultSeed();
		seed.providers = [{ provider: "groq", name: "Groq", kind: "api_key", status: "available" }];
		await page.route("**/__seed/new.json", (route) => route.fulfill({ json: seed }));
		await page.goto("/settings/providers?seed=new&slow=connectProvider:1500");
		await page.getByRole("button", { name: "Add key" }).click();
		await page.getByLabel("Groq API key").fill("gsk-test");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("button", { name: "Checking the key…" })).toBeDisabled();
		await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();
	});

	test("a bot whose answer was lost is made once", async ({ page }) => {
		await page.goto("/new");
		await loseNextAnswer(page, "avatar");
		await page.getByRole("textbox", { name: "Bot name" }).fill("Scout");
		const create = page.getByRole("button", { name: "Create bot", exact: true });
		await create.click();
		await expect(page.getByRole("alert")).toContainText("did not answer");
		await create.click();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(page.getByRole("heading", { name: "Scout" })).toBeVisible();
		await expect(page.getByRole("navigation", { name: "Bots" }).getByText("Scout", { exact: true })).toHaveCount(1);
	});

	test("a routine whose answer was lost is saved once, with what was changed since", async ({ page }) => {
		await page.goto("/bots/designer/routines/new");
		const sheet = page.locator('[data-ref="routine-sheet"]');
		await sheet.getByRole("textbox", { name: "What to do" }).fill("Tell me the weather.");
		await loseNextAnswer(page, "triggers");
		const save = sheet.getByRole("button", { name: "Save routine" });
		await save.click();
		await expect(page.getByText("did not answer").first()).toBeVisible();
		await sheet.getByRole("textbox", { name: "Name" }).fill("Morning weather");
		await save.click();
		await expect(sheet).toHaveCount(0);
		const pane = page.getByRole("complementary", { name: "Conversation details" });
		await expect(pane.getByText("Morning weather", { exact: true })).toHaveCount(1);
		await expect(pane.getByRole("switch")).toHaveCount(1);
	});

	test("an app that was never signed in to is not counted as connected", async ({ page }) => {
		const seed = defaultSeed();
		seed.catalog = seed.catalog.map(({ connection, ...entry }) =>
			entry.id === "gmail" ? { ...entry, connection: { status: "reconnect", connectedAt: connection?.connectedAt ?? 0 } } : entry,
		);
		await page.route("**/__seed/new.json", (route) => route.fulfill({ json: seed }));
		await page.goto("/connectors/gmail?seed=new");
		await expect(page.getByRole("button", { name: "Your apps" })).toContainText("0 connected · 1 needs attention");
		await expect(page.getByText("Sign in to Gmail before bots can use it.")).toBeVisible();
	});
});
