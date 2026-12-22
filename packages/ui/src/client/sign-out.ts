import { leaveDevicePush } from "./device-push.ts";

export async function signOut(): Promise<void> {
	await fetch("/auth/sign-out", { method: "POST", credentials: "same-origin" }).catch(() => undefined);
	await leaveDevicePush();
	location.assign("/");
}
