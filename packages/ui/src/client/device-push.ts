import type { ApiClient } from "@heygofer/protocol";

const LEAVE_WAIT_MS = 2_000;
const TURNED_ON_BY = "kb.push-account";

const keyBytes = (key: string) =>
	Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const sameKey = (held: ArrayBuffer | null, wanted: Uint8Array) => {
	const bytes = held && new Uint8Array(held);
	return bytes?.length === wanted.length && bytes.every((byte, index) => byte === wanted[index]);
};

function turnedOnBy(): string | null {
	try {
		return localStorage.getItem(TURNED_ON_BY);
	} catch {
		return null;
	}
}

export const devicePushOn = async (registration: ServiceWorkerRegistration, accountId: string): Promise<boolean> =>
	turnedOnBy() === accountId && (await registration.pushManager.getSubscription()) !== null;

export async function subscribeDevice(
	api: ApiClient,
	registration: ServiceWorkerRegistration,
	accountId: string,
): Promise<void> {
	const { publicKey } = await api.getPushKey({});
	if (!publicKey) throw new Error("this server has no push key");
	const wanted = keyBytes(publicKey);
	const held = await registration.pushManager.getSubscription();
	if (held && !sameKey(held.options.applicationServerKey, wanted)) {
		await held.unsubscribe();
		await api.unsubscribePush({ endpoint: held.endpoint });
	}
	const subscription = await registration.pushManager.subscribe({
		userVisibleOnly: true,
		applicationServerKey: wanted,
	});
	await api.subscribePush({ subscription: subscription.toJSON() });
	localStorage.setItem(TURNED_ON_BY, accountId);
}

export async function unsubscribeDevice(registration: ServiceWorkerRegistration): Promise<void> {
	await (await registration.pushManager.getSubscription())?.unsubscribe();
	localStorage.removeItem(TURNED_ON_BY);
}

export async function renewDevicePush(api: ApiClient, accountId: string): Promise<void> {
	const by = turnedOnBy();
	if (!by || !("serviceWorker" in navigator && "PushManager" in window)) return;
	const registration = await navigator.serviceWorker.ready;
	if (by !== accountId) return unsubscribeDevice(registration);
	if (Notification.permission === "granted" && (await registration.pushManager.getSubscription()))
		await subscribeDevice(api, registration, accountId);
}

export async function leaveDevicePush(): Promise<void> {
	if (!("serviceWorker" in navigator && "PushManager" in window)) return;
	const leave = async () => {
		const registration = await navigator.serviceWorker.getRegistration();
		if (registration) await unsubscribeDevice(registration);
	};
	await Promise.race([leave(), new Promise((resolve) => setTimeout(resolve, LEAVE_WAIT_MS))]).catch(() => undefined);
}
