import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, type ElectronApplication, expect, test } from "@playwright/test";

// No trailing separator: on Windows `...\"` would escape the closing quote of the argument.
const appDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const profiles: string[] = [];
let running: ElectronApplication | undefined;

async function launch(env: Record<string, string>): Promise<ElectronApplication> {
	const profile = mkdtempSync(join(tmpdir(), "bots-desktop-"));
	profiles.push(profile);
	running = await electron.launch({ args: [appDir], env: { ...process.env, BOTS_DESKTOP_USER_DATA: profile, ...env } });
	return running;
}

test.afterEach(async () => {
	await running?.close();
	running = undefined;
	for (const profile of profiles.splice(0)) rmSync(profile, { recursive: true, force: true });
});

test("shows the HeyGofer app from app://desktop on the in-memory backend", async () => {
	const app = await launch({ HEYGOFER_FAKE: "1" });
	const page = await app.firstWindow();
	await expect(page).toHaveTitle("HeyGofer");
	expect(page.url().startsWith("app://desktop/")).toBe(true);
	await expect(page.getByText("Reviewer", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
	await expect
		.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((window) => window.isVisible())), { timeout: 20_000 })
		.toBe(true);
	const shot = await page.screenshot({ path: join(appDir, "test-results", "fake-backend.png") });
	expect(shot.byteLength).toBeGreaterThan(10_000);
});

test("offers the browser sign-in when signed out, and its sandbox reaches only the host methods", async () => {
	const app = await launch({ HEYGOFER_ORIGIN: "http://127.0.0.1:9" });
	const page = await app.firstWindow();
	await expect(page.getByRole("heading", { name: "Sign in to HeyGofer" })).toBeVisible({ timeout: 20_000 });
	await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled();
	const sandbox = await page.evaluate(async () => {
		const host = (window as unknown as { botsHost: { call(method: string, params: object): Promise<unknown> } }).botsHost;
		const refused = await host.call("bots/notAMethod", {}).then(
			() => "answered",
			(error: Error) => error.message,
		);
		const status = await host.call("bots/status", {});
		const scope = await host.call("bots/ticket", { scope: "everything" }).then(
			() => "answered",
			(error: Error) => error.message,
		);
		return { node: typeof (window as unknown as { require?: unknown }).require, refused, status, scope };
	});
	expect(sandbox.node).toBe("undefined");
	expect(sandbox.refused).toContain("Unknown host method");
	expect(sandbox.status).toEqual({ signedIn: false, origin: "http://127.0.0.1:9" });
	expect(sandbox.scope).toContain("Unknown ticket scope");
});

test("signs out from Settings, back to the sign-in screen, where the browser can be opened again", async () => {
	const app = await launch({ HEYGOFER_FAKE: "1" });
	const page = await app.firstWindow();
	await expect(page.getByText("Reviewer", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
	await app.evaluate(({ shell }) => {
		const opened: string[] = [];
		(globalThis as unknown as { opened: string[] }).opened = opened;
		shell.openExternal = async (url: string) => void opened.push(url);
	});
	await page.keyboard.press("Control+k");
	await page.keyboard.type("Settings: General");
	await page.keyboard.press("Enter");
	await page.getByRole("button", { name: "Sign out", exact: true }).click();
	await expect(page.getByRole("heading", { name: "Sign in to HeyGofer" })).toBeVisible();
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await page.getByRole("button", { name: "Open the browser again" }).click();
	await expect(page.getByRole("button", { name: "Open the browser again" })).toBeVisible();
	await expect(page.getByRole("alert")).toHaveCount(0);
	expect(await app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened.length)).toBe(2);
	await page.screenshot({ path: join(appDir, "test-results", "signed-out.png") });
});

test("sends passkey steps to the browser instead of asking the window, whose origin no passkey belongs to", async () => {
	const app = await launch({ HEYGOFER_FAKE: "1" });
	const page = await app.firstWindow();
	await expect(page.getByText("Reviewer", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
	await app.evaluate(({ shell }) => {
		const opened: string[] = [];
		(globalThis as unknown as { opened: string[] }).opened = opened;
		shell.openExternal = async (url: string) => void opened.push(url);
	});
	await page.evaluate(() => {
		const asked = { count: 0 };
		(window as unknown as { asked: typeof asked }).asked = asked;
		Object.defineProperty(navigator, "credentials", { value: { create: async () => (asked.count++, null) } });
	});
	await page.keyboard.press("Control+k");
	await page.keyboard.type("Settings: General");
	await page.keyboard.press("Enter");
	await page.getByRole("button", { name: "Add a passkey" }).click();
	await expect(page.getByText(/^Add the passkey in Settings there/)).toBeVisible();
	expect(await page.evaluate(() => (window as unknown as { asked: { count: number } }).asked.count)).toBe(0);
	await page.getByRole("button", { name: "Export", exact: true }).click();
	await expect(page.getByText(/^Export your data in Settings there/)).toBeVisible();
	await page.evaluate(() => window.open("https://heygofer.example/settings/account"));
	await expect.poll(() => app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened)).toEqual(["https://heygofer.example/settings/account"]);
	await page.screenshot({ path: join(appDir, "test-results", "passkey-in-browser.png") });
});
