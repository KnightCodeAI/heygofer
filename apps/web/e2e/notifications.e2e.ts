import { expect, REAL, test } from "./fixtures.ts";

const key = (fill: number) => Buffer.from([4, ...Array.from({ length: 64 }, () => fill)]).toString("base64url");

test("a browser with notifications on registers again when the app opens, and gives them up on signing out", async ({ page, context }) => {
	test.skip(!REAL, "only the real backend keeps a browser's registration");
	await context.grantPermissions(["notifications"]);
	await page.addInitScript(() => {
		type Held = { endpoint: string; key: number[] };
		const read = () => JSON.parse(localStorage.getItem("held-push") ?? "null") as Held | null;
		const shown = (held: Held) => ({
			endpoint: held.endpoint,
			options: { applicationServerKey: Uint8Array.from(held.key).buffer },
			toJSON: () => ({ endpoint: held.endpoint, keys: { p256dh: "p", auth: "a" } }),
			unsubscribe: async () => {
				localStorage.removeItem("held-push");
				return true;
			},
		});
		Object.defineProperty(Notification, "permission", { get: () => "granted" });
		const push = PushManager.prototype as unknown as Record<string, unknown>;
		push.getSubscription = async () => {
			const held = read();
			return held && shown(held);
		};
		push.subscribe = async ({ applicationServerKey }: { applicationServerKey: Uint8Array }) => {
			const held = read() ?? { endpoint: `https://push.example/${crypto.randomUUID()}`, key: [...applicationServerKey] };
			localStorage.setItem("held-push", JSON.stringify(held));
			return shown(held);
		};
	});
	let serverKey = key(1);
	await page.route("**/api/push/key", (route) => route.fulfill({ json: { publicKey: serverKey } }));
	const registered = () =>
		page
			.waitForResponse((response) => response.url().endsWith("/api/push") && response.request().method() === "POST")
			.then((response) => (response.request().postDataJSON() as { subscription: { endpoint: string } }).subscription.endpoint);
	const held = () => page.evaluate(() => localStorage.getItem("held-push"));

	await page.goto("/settings");
	const device = page.getByRole("switch", { name: "Notifications on this device" });
	const first = registered();
	await device.click();
	const endpoint = await first;
	await expect(device).toBeChecked();

	const again = registered();
	await page.reload();
	expect(await again).toBe(endpoint);

	serverKey = key(2);
	const moved = registered();
	await page.reload();
	expect(await moved).not.toBe(endpoint);

	await page.goto("/settings/account");
	await page.getByRole("button", { name: "Sign out", exact: true }).click();
	await expect(page.getByRole("button", { name: "Continue with GitHub" })).toBeVisible();
	expect(await held()).toBeNull();
});
