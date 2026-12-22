import { expect, REAL, test } from "./fixtures.ts";

const OUTSIDE = ["javascript:document.documentElement.dataset.ran='yes'", "https://evil.example/", "//evil.example/", "/\\evil.example/"];

test.describe("the address a sign-in goes on to", () => {
	test.skip(REAL, "the passkey and the server's answers are made here");

	test.beforeEach(async ({ page }) => {
		await page.addInitScript(() => {
			const bytes = new Uint8Array([1]).buffer;
			const credential = {
				id: "AQ",
				rawId: bytes,
				type: "public-key",
				response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes, userHandle: null },
				getClientExtensionResults: () => ({}),
			};
			Object.defineProperty(navigator.credentials, "get", { value: () => Promise.resolve(credential) });
		});
		await page.route("**/auth/options", (route) => route.fulfill({ json: { github: false, google: false, mail: true } }));
		await page.route("**/auth/passkey/options", (route) => route.fulfill({ json: { challenge: "AQ" } }));
		await page.route("**/auth/passkey", (route) => route.fulfill({ json: { ok: true } }));
		await page.route("https://evil.example/**", (route) => route.fulfill({ contentType: "text/html", body: "outside" }));
	});

	for (const next of OUTSIDE)
		test(`is HeyGofer's own page when the link says ${next.slice(0, 11)}`, async ({ page, baseURL }) => {
			await page.goto(`/signin?next=${encodeURIComponent(next)}`);
			await page.getByRole("button", { name: "Sign in with a passkey" }).click();
			await expect.poll(() => new URL(page.url()).pathname === "/signin", { message: "still on the sign-in page", timeout: 5_000 }).toBe(false);
			expect(new URL(page.url()).origin).toBe(baseURL);
			await expect(page.locator("html")).not.toHaveAttribute("data-ran");
		});

	test("is the page the person came for", async ({ page }) => {
		await page.goto(`/signin?next=${encodeURIComponent("/settings/usage")}`);
		await page.getByRole("button", { name: "Sign in with a passkey" }).click();
		await expect(page).toHaveURL(/\/settings\/usage$/);
	});

	test("opens with a made-up error in the address", async ({ page }) => {
		await page.goto("/signin?error=__proto__");
		await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
	});

	test("is kept when a Google or GitHub sign-in fails and the person signs in another way", async ({ page }) => {
		await page.goto(`/signin?error=unreachable&next=${encodeURIComponent("/settings/usage")}`);
		await expect(page.getByRole("alert")).toContainText("did not answer");
		await expect.poll(() => page.evaluate(() => JSON.stringify(history.state))).not.toContain("error=");
		await page.reload();
		await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
		await expect(page.getByRole("alert")).toHaveCount(0);
		await page.getByRole("button", { name: "Sign in with a passkey" }).click();
		await expect(page).toHaveURL(/\/settings\/usage$/);
	});

	test("says that the account is being deleted, after GitHub and after a passkey", async ({ page }) => {
		await page.goto("/signin?error=closing");
		await expect(page.getByRole("alert")).toContainText("This account is being deleted");
		await page.goto("/signin?next=%2Fsettings%2Fusage");
		await expect(page.getByRole("alert")).toHaveCount(0);
		await page.route("**/auth/passkey", (route) => route.fulfill({ status: 409, json: { error: "closing" } }));
		await page.getByRole("button", { name: "Sign in with a passkey" }).click();
		await expect(page.getByRole("alert")).toContainText("This account is being deleted");
	});

	for (const [reason, said] of [
		["elsewhere", "already opens another HeyGofer account"],
		["denied", "You cancelled"],
		["other_browser", "started in another tab or browser"],
		["unreachable", "GitHub did not finish the sign-in"],
	] as const)
		test(`says once why a sign-in was not linked: ${reason}`, async ({ page }) => {
			await page.goto(`/settings/account?link_error=${reason}&link=github`);
			await expect(page.locator(".kb-alert")).toContainText("GitHub was not linked");
			await expect(page.locator(".kb-alert")).toContainText(said);
			await page.reload();
			await expect(page.getByText("Not linked").first()).toBeVisible();
			await expect(page.locator(".kb-alert")).toHaveCount(0);
		});

	test("says why Slack was not connected when Slack sent back someone signed out", async ({ page }) => {
		await page.goto(`/signin?next=${encodeURIComponent("/settings/channels?slack=signed_out")}`);
		await page.getByRole("button", { name: "Sign in with a passkey" }).click();
		await expect(page.getByRole("alert")).toContainText("Slack was not connected");
		await expect(page.getByRole("alert")).toContainText("signed out");
		await page.reload();
		await expect(page.getByRole("button", { name: "Link DMs" })).toBeVisible();
		await expect(page.getByText("Slack was not connected")).toHaveCount(0);
	});

	for (const [outcome, said] of [
		["failed", "did not finish"],
		["cancelled", "You cancelled"],
		["expired", "expired"],
		["other_account", "another HeyGofer account"],
		["installed", "Slack is connected"],
	] as const)
		test(`says how a Slack install ended: ${outcome}`, async ({ page }) => {
			await page.goto(`/settings/channels?slack=${outcome}`);
			await expect(page.locator(".kb-alert")).toContainText(said);
		});

	test("stops saying Slack was not connected once the person starts again", async ({ page }) => {
		await page.goto("/settings/channels?slack=cancelled");
		await expect(page.locator(".kb-alert")).toContainText("You cancelled");
		const popup = page.waitForEvent("popup");
		await page.getByRole("button", { name: "Reinstall" }).click();
		await (await popup).close();
		await expect(page.locator(".kb-alert")).toHaveCount(0);
	});

	for (const made of ["__proto__", "constructor", "toString"])
		test(`says nothing for a made-up ${made}`, async ({ page }) => {
			await page.goto(`/settings/channels?slack=${made}`);
			await expect(page.getByRole("button", { name: "Link DMs" })).toBeVisible();
			await expect(page.locator(".kb-alert")).toHaveCount(0);
		});
});
