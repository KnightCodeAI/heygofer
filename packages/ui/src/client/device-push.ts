import type { ApiClient } from "@heygofer/protocol";

const LEAVE_WAIT_MS = 2_000;

const keyBytes = (key: string) =>
	Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const sameKey = (held: ArrayBuffer | null, wanted: Uint8Array) => {
	const bytes = held && new Uint8Array(held);
	return bytes?.length === wanted.length && bytes.every((byte, index) => byte === wanted[index]);
};

const pushReady = async (): Promise<ServiceWorkerRegistration | undefined> =>
	"serviceWorker" in navigator && "PushManager" in window ? navigator.serviceWorker.ready : undefined;

export async function subscribeDevice(api: ApiClient, registration: ServiceWorkerRegistration): Promise<void> {
	const wanted = keyBytes((await api.getPushKey({})).publicKey);
	const held = await registration.pushManager.getSubscription();
	if (held && !sameKey(held.options.applicationServerKey, wanted)) await held.unsubscribe();
	const subscription = await registration.pushManager.subscribe({
		userVisibleOnly: true,
		applicationServerKey: wanted,
	});
	await api.subscribePush({ subscription: subscription.toJSON() });
}

export async function renewDevicePush(api: ApiClient): Promise<void> {
	const registration = await pushReady();
	if (registration && (await registration.pushManager.getSubscription())) await subscribeDevice(api, registration);
}

export async function leaveDevicePush(): Promise<void> {
	if (!("serviceWorker" in navigator)) return;
	const leave = navigator.serviceWorker
		.getRegistration()
		.then((registration) => registration?.pushManager?.getSubscription())
		.then((subscription) => subscription?.unsubscribe());
	await Promise.race([leave, new Promise((resolve) => setTimeout(resolve, LEAVE_WAIT_MS))]).catch(() => undefined);
}
