import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeBackend, defaultSeed } from "@heygofer/protocol";
import { _electron as electron, type ElectronApplication, expect, test } from "@playwright/test";

// No trailing separator: on Windows `...\"` would escape the closing quote of the argument.
const appDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const profiles: string[] = [];
let running: ElectronApplication | undefined;
let serving: Server | undefined;

const PICTURE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const SERVER_FILES: Record<string, { name: string; mime: string; body: Buffer }> = {
	"f-report": { name: "pr-11-review.md", mime: "text/markdown", body: Buffer.from("Two of the tests are flaky.") },
	"f-chart": { name: "chart.png", mime: "image/png", body: PICTURE },
};

async function serve(): Promise<{ origin: string; heard: string[]; holdNext(): { arrived: Promise<void>; refuse(): void } }> {
	const seed = defaultSeed();
	seed.files.push({ id: "f-chart", name: "chart.png", size: PICTURE.length, mime: "image/png", kind: "bot-output", botId: "reviewer", createdAt: Date.now() });
	const fake = createFakeBackend(seed);
	const heard: string[] = [];
	let held: { arrive(): void; refused: Promise<void> } | undefined;
	const answer = (path: string, init: RequestInit): Promise<Response> | Response => {
		if (path === "/healthz" || path === "/auth/sign-out") return Response.json({ ok: true });
		if (path === "/auth/desktop/exchange") return Response.json({ token: "desktop-session", accountId: seed.account.id });
		if (path === "/api/tickets") return Response.json({ ticket: "ticket", expiresAt: Date.now() + 600_000 });
		return fake.fetch(`https://bots.example${path}`, init);
	};
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const path = request.url ?? "/";
		if (path === "/auth/sign-out") await new Promise((resolve) => setTimeout(resolve, 500));
		if (response.destroyed) return;
		if (path === "/auth/desktop/exchange" && held) {
			const { arrive, refused } = held;
			held = undefined;
			arrive();
			await refused;
			return void response.writeHead(401, { "content-type": "application/json" }).end("{}");
		}
		if (path.startsWith("/auth/")) heard.push(`${path} ${request.headers.authorization}`);
		const [, fileId, content] = /^\/api\/files\/([^/]+?)(\/content)?$/.exec(path) ?? [];
		const file = SERVER_FILES[fileId ?? ""];
		if (file && content) {
			if (request.headers.authorization !== "Bearer desktop-session") return void response.writeHead(401).end();
			return void response.writeHead(200, { "content-type": file.mime, "content-disposition": `attachment; filename="${file.name}"` }).end(file.body);
		}
		const cors = {
			"access-control-allow-origin": "*",
			"access-control-allow-headers": "authorization, content-type",
			"access-control-allow-methods": "*",
		};
		if (request.method === "OPTIONS") return void response.writeHead(204, cors).end();
		if (file && request.method === "GET") {
			const ref = seed.files.find((candidate) => candidate.id === fileId);
			return void response.writeHead(200, { "content-type": "application/json", ...cors }).end(JSON.stringify({ file: ref, url: `${path}/content` }));
		}
		const answered = await answer(path, {
			method: request.method!,
			headers: { "content-type": request.headers["content-type"] ?? "application/json" },
			...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
		});
		response.writeHead(answered.status, { ...Object.fromEntries(answered.headers), ...cors });
		response.end(Buffer.from(await answered.arrayBuffer()));
	});
	serving = server;
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const holdNext = () => {
		const arrived = Promise.withResolvers<void>();
		const refused = Promise.withResolvers<void>();
		held = { arrive: arrived.resolve, refused: refused.promise };
		return { arrived: arrived.promise, refuse: refused.resolve };
	};
	return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, heard, holdNext };
}

const openedBy = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened);

async function startSignIn(app: ElectronApplication, presses = 2): Promise<{ urls: string[]; state: string }> {
	const page = await app.firstWindow();
	await app.evaluate(({ shell, safeStorage }) => {
		const opened: string[] = [];
		(globalThis as unknown as { opened: string[] }).opened = opened;
		shell.openExternal = async (url: string) => void opened.push(url);
		if (process.platform === "linux") safeStorage.setUsePlainTextEncryption(true);
	});
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	for (let press = 1; press < presses; press++) await page.getByRole("button", { name: "Open the browser again" }).click();
	await expect.poll(async () => (await openedBy(app)).length).toBe(presses);
	await expect(page.getByRole("alert")).toHaveCount(0);
	const urls = await openedBy(app);
	return { urls, state: new URL(urls[0]!).searchParams.get("state")! };
}

const finishSignIn = (app: ElectronApplication, state: string) =>
	app.evaluate(({ app: main }, url) => void main.emit("second-instance", {}, [url]), `heygofer://signin?code=good&state=${state}`);

async function hold(files: string[]): Promise<() => Promise<void>> {
	const holder = spawn(
		"powershell",
		[
			"-NoProfile",
			"-Command",
			"$held = $env:HELD_FILES -split '\\|' | ForEach-Object { [IO.File]::Open($_, 'Open', 'Read', 'Read') }; 'held'; [Console]::In.ReadLine()",
		],
		{ env: { ...process.env, HELD_FILES: files.join("|") } },
	);
	await once(holder.stdout, "data");
	return async () => {
		holder.kill();
		await once(holder, "exit");
	};
}

async function signInThroughBrowser(app: ElectronApplication): Promise<string[]> {
	const page = await app.firstWindow();
	const { urls, state } = await startSignIn(app);
	await finishSignIn(app, state);
	await expect(page.getByText("Reviewer", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
	return urls;
}

const chooseFromMenu = (app: ElectronApplication, label: string) =>
	app.evaluate(({ Menu }, wanted) => {
		const account = Menu.getApplicationMenu()?.items.find((item) => item.label === "Account");
		account?.submenu?.items.find((item) => item.label === wanted)?.click();
	}, label);

async function useHostedServer(app: ElectronApplication): Promise<void> {
	const asking = app.waitForEvent("window");
	await chooseFromMenu(app, "Change server…");
	await asking;
	await app.evaluate(({ BrowserWindow }) => {
		const dialog = BrowserWindow.getAllWindows().find((window) => window.getParentWindow());
		dialog?.webContents.emit("will-navigate", { preventDefault: () => undefined }, "https://choose-server.invalid/?use=hosted");
	});
}

async function launch(env: Record<string, string>, server?: string): Promise<ElectronApplication> {
	const profile = mkdtempSync(join(tmpdir(), "bots-desktop-"));
	profiles.push(profile);
	if (server) writeFileSync(join(profile, "server"), server);
	running = await electron.launch({ args: [appDir], env: { ...process.env, BOTS_DESKTOP_USER_DATA: profile, ...env } });
	return running;
}

test.afterEach(async () => {
	await running?.close();
	running = undefined;
	serving?.closeAllConnections();
	serving?.close();
	serving = undefined;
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

test("signs in with the first of two browser tabs, and signs out on the server from Settings, the menu bar and the sidebar", async () => {
	const { origin, heard } = await serve();
	const app = await launch({ HEYGOFER_ORIGIN: origin });
	const page = await app.firstWindow();
	const urls = await signInThroughBrowser(app);
	expect(urls[1]).toBe(urls[0]);
	await page.keyboard.press("Control+k");
	await page.keyboard.type("Settings: General");
	await page.keyboard.press("Enter");
	await page.getByRole("button", { name: "Sign out", exact: true }).click();
	await expect(page.getByRole("heading", { name: "Sign in to HeyGofer" })).toBeVisible();
	await page.screenshot({ path: join(appDir, "test-results", "signed-out.png") });
	const exchange = "/auth/desktop/exchange undefined";
	const signedOut = "/auth/sign-out Bearer desktop-session";
	expect(heard).toEqual([exchange, signedOut]);
	await signInThroughBrowser(app);
	await chooseFromMenu(app, "Sign out");
	await expect(page.getByRole("heading", { name: "Sign in to HeyGofer" })).toBeVisible();
	await signInThroughBrowser(app);
	await page.getByRole("button", { name: "Open account menu" }).click();
	await page.getByRole("menuitem", { name: "Log out" }).click();
	await expect(page.getByRole("heading", { name: "Sign in to HeyGofer" })).toBeVisible();
	expect(heard).toEqual([exchange, signedOut, exchange, signedOut, exchange, signedOut]);
});

test("signs out while another program holds the stored session, and stays signed out", async () => {
	test.skip(process.platform !== "win32", "only Windows keeps a held file from being removed");
	const { origin, heard } = await serve();
	const app = await launch({ HEYGOFER_ORIGIN: origin });
	const page = await app.firstWindow();
	await signInThroughBrowser(app);
	const session = join(profiles.at(-1)!, "bots-session");
	const release = await hold([session]);
	try {
		await page.keyboard.press("Control+k");
		await page.keyboard.type("Settings: General");
		await page.keyboard.press("Enter");
		await page.getByRole("button", { name: "Sign out", exact: true }).click();
		await expect(page.getByRole("heading", { name: "Sign in to HeyGofer" })).toBeVisible();
		await page.screenshot({ path: join(appDir, "test-results", "signed-out-while-held.png") });
		expect(heard.at(-1)).toBe("/auth/sign-out Bearer desktop-session");
		expect(existsSync(session)).toBe(true);
	} finally {
		await release();
	}
});

test("keeps the server while another program holds both files of the sign-in, and changes it once they are free", async () => {
	test.skip(process.platform !== "win32", "only Windows keeps a held file from being removed");
	const { origin, heard } = await serve();
	const app = await launch({}, origin);
	const page = await app.firstWindow();
	await signInThroughBrowser(app);
	const profile = profiles.at(-1)!;
	await app.evaluate(({ app: main, dialog }) => {
		main.relaunch = () => undefined;
		const said: string[] = [];
		(globalThis as unknown as { said: string[] }).said = said;
		dialog.showErrorBox = (title, content) => void said.push(`${title}: ${content}`);
	});
	const release = await hold([join(profile, "bots-session"), join(profile, "bots-account")]);
	try {
		await useHostedServer(app);
		await expect
			.poll(() => app.evaluate(() => (globalThis as unknown as { said: string[] }).said))
			.toEqual([expect.stringMatching(/^The server was not changed: Another program is using the files of your sign-in/)]);
		await expect(page.getByRole("heading", { name: "Sign in to HeyGofer" })).toBeVisible();
		expect(heard.at(-1)).toBe("/auth/sign-out Bearer desktop-session");
		expect(readFileSync(join(profile, "server"), "utf8")).toBe(origin);
	} finally {
		await release();
	}
	const closed = app.waitForEvent("close");
	await useHostedServer(app);
	await closed;
	running = undefined;
	expect(["bots-session", "bots-account", "server"].filter((name) => existsSync(join(profile, name)))).toEqual([]);
});

test("says so and stays signed out when the new server cannot be saved", async () => {
	test.skip(process.platform !== "win32", "only Windows keeps a held file from being replaced");
	const { origin } = await serve();
	const app = await launch({}, origin);
	const page = await app.firstWindow();
	await signInThroughBrowser(app);
	const file = join(profiles.at(-1)!, "server");
	await app.evaluate(({ app: main, dialog }) => {
		main.relaunch = () => undefined;
		const said: string[] = [];
		(globalThis as unknown as { said: string[] }).said = said;
		dialog.showErrorBox = (title, content) => void said.push(`${title}: ${content}`);
	});
	const release = await hold([file]);
	try {
		await useHostedServer(app);
		await expect
			.poll(() => app.evaluate(() => (globalThis as unknown as { said: string[] }).said))
			.toEqual([expect.stringMatching(/^The server was not changed: You are signed out, but/)]);
		await expect(page.getByRole("heading", { name: "Sign in to HeyGofer" })).toBeVisible();
		expect(readFileSync(file, "utf8")).toBe(origin);
	} finally {
		await release();
	}
});

test("a sign-in that fails while a newer press waits on its own tab does not say to start again", async () => {
	const { origin, holdNext } = await serve();
	const app = await launch({ HEYGOFER_ORIGIN: origin });
	const page = await app.firstWindow();
	const { state } = await startSignIn(app, 1);
	const check = holdNext();
	await finishSignIn(app, state);
	await check.arrived;
	await page.getByRole("button", { name: "Open the browser again" }).click();
	check.refuse();
	await expect.poll(async () => (await openedBy(app)).length).toBe(2);
	await expect(page.getByRole("alert")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Open the browser again" })).toBeVisible();
	await page.screenshot({ path: join(appDir, "test-results", "newer-press.png") });
	await finishSignIn(app, new URL((await openedBy(app)).at(-1)!).searchParams.get("state")!);
	await expect(page.getByText("Reviewer", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
});

test("a window reloaded while the browser signs in opens signed in", async () => {
	const { origin } = await serve();
	const app = await launch({ HEYGOFER_ORIGIN: origin });
	const page = await app.firstWindow();
	const { state } = await startSignIn(app);
	await page.reload();
	await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
	await finishSignIn(app, state);
	await expect(page.getByText("Reviewer", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
});

test("changing the server ends the session on the one it leaves", async () => {
	const { origin, heard } = await serve();
	const app = await launch({}, origin);
	await signInThroughBrowser(app);
	const closed = app.waitForEvent("close");
	await app.evaluate(({ app: main }) => void (main.relaunch = () => undefined));
	await useHostedServer(app);
	await closed;
	running = undefined;
	expect(heard.at(-1)).toBe("/auth/sign-out Bearer desktop-session");
});

test("signs out of the in-memory backend and back in", async () => {
	const app = await launch({ HEYGOFER_FAKE: "1" });
	const page = await app.firstWindow();
	await expect(page.getByText("Reviewer", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
	await chooseFromMenu(app, "Sign out");
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(page.getByText("Reviewer", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
});

test("says why bots cannot use this computer when the switch is refused because the session was lost", async () => {
	const { origin } = await serve();
	const app = await launch({ HEYGOFER_ORIGIN: origin });
	const page = await app.firstWindow();
	await signInThroughBrowser(app);
	await page.keyboard.press("Control+k");
	await page.keyboard.type("Settings: Computer");
	await page.keyboard.press("Enter");
	const access = page.getByRole("switch", { name: "Let bots use this computer" });
	await expect(access).not.toBeChecked();
	rmSync(join(profiles.at(-1)!, "bots-session"));
	await access.click();
	await expect(page.getByRole("alert")).toHaveText("Sign in to HeyGofer first.");
	await expect(access).not.toBeChecked();
	await page.screenshot({ path: join(appDir, "test-results", "computer-refused.png") });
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

test("shows and saves the files a bot made, which only the server has", async () => {
	const { origin } = await serve();
	const app = await launch({ HEYGOFER_ORIGIN: origin });
	const page = await app.firstWindow();
	await signInThroughBrowser(app);
	const saved = join(profiles.at(-1)!, "saved.md");
	await app.evaluate(({ session }, path) => void session.defaultSession.on("will-download", (_event, item) => item.setSavePath(path)), saved);
	await page.getByText("Reviewer", { exact: true }).first().click();
	await page.getByRole("button", { name: "View conversation details" }).first().click();
	await page.getByRole("tab", { name: "Advanced" }).click();
	const thumb = page.locator(".kb-library__thumb img");
	await expect.poll(() => thumb.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
	await page.getByRole("button", { name: "pr-11-review.md", exact: true }).click();
	await expect(page.getByRole("dialog")).toContainText("Two of the tests are flaky.");
	await page.screenshot({ path: join(appDir, "test-results", "server-file.png") });
	await page.getByRole("button", { name: "Download" }).click();
	await expect.poll(() => existsSync(saved) && readFileSync(saved, "utf8")).toBe("Two of the tests are flaky.");
	expect(await page.evaluate(() => fetch("/api/account").then((answer) => answer.status))).toBe(404);
});
