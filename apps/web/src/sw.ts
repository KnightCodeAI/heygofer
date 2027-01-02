type Payload = { title?: string; body?: string; path?: string; tag?: string };

const sw = self as unknown as ServiceWorkerGlobalScope;

function target(path: unknown): string {
	try {
		const url = new URL(typeof path === "string" ? path : "/", sw.location.origin);
		return url.origin === sw.location.origin ? url.href : sw.location.origin;
	} catch {
		return sw.location.origin;
	}
}

sw.addEventListener("install", () => void sw.skipWaiting());
sw.addEventListener("activate", (event) => event.waitUntil(sw.clients.claim()));

sw.addEventListener("push", (event) => {
	let payload: Payload = {};
	try {
		const body: unknown = event.data?.json();
		if (body && typeof body === "object") {
			const fields = body as Record<string, unknown>;
			const text = (key: string) => (typeof fields[key] === "string" ? (fields[key] as string) : undefined);
			payload = { title: text("title"), body: text("body"), path: text("path"), tag: text("tag") };
		}
	} catch {}
	event.waitUntil(
		sw.registration.showNotification(payload.title ?? "HeyGofer", {
			body: payload.body,
			tag: payload.tag,
			icon: "/icon-192.png",
			data: { url: target(payload.path) },
		}),
	);
});

const APP_ANSWERS_MS = 1_500;

function opensItself(page: WindowClient, url: string): Promise<boolean> {
	const { pathname, search } = new URL(url);
	const { port1, port2 } = new MessageChannel();
	return new Promise((resolve) => {
		port1.onmessage = () => resolve(true);
		setTimeout(() => resolve(false), APP_ANSWERS_MS);
		page.postMessage({ open: `${pathname}${search}` }, [port2]);
	});
}

sw.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const url = target((event.notification.data as { url?: string } | null)?.url);
	event.waitUntil(
		(async () => {
			const windows = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
			const open = windows.find((w) => new URL(w.url).origin === sw.location.origin);
			if (!open) return sw.clients.openWindow(url);
			await open.focus().catch(() => undefined);
			if (await opensItself(open, url)) return;
			await open.navigate(url).catch(() => sw.clients.openWindow(url));
		})(),
	);
});

