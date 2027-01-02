import { leaveDevicePush } from "./device-push.ts";
import { UnsentMessages } from "./unsent.ts";

export async function signOut(): Promise<void> {
	await fetch("/auth/sign-out", { method: "POST", credentials: "same-origin" }).catch(() => undefined);
	await leaveDevicePush();
	new UnsentMessages().forget();
	location.assign("/");
}
