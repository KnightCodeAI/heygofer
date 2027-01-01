import "@heygofer/ui/styles.css";
import { type Account, ApiError } from "@heygofer/protocol";
import { adoptAddress, BotsApp, hearSearchKey, renewDevicePush, searchKeyWasPressed } from "@heygofer/ui";
import { UnsentMessages } from "@heygofer/ui/unsent";
import { type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createClient } from "./client.ts";
import { Gallery } from "./gallery.tsx";
import { ChooseHandle, SignIn, type SignInOptions, Starting, suggestHandle } from "./signin.tsx";

const root = createRoot(document.getElementById("root") as HTMLElement);
const draw = (node: ReactNode) => root.render(<StrictMode>{node}</StrictMode>);
const waits = [setTimeout(() => draw(<Starting />), 1_000), setTimeout(() => draw(<Starting late />), 15_000)];
const show = (node: ReactNode) => {
	waits.forEach(clearTimeout);
	draw(node);
};

if (import.meta.env.DEV && location.pathname === "/__gallery") {
	show(<Gallery />);
} else {
	adoptAddress();
	hearSearchKey();
	navigator.serviceWorker?.register("/sw.js").catch(() => undefined);
	const client = await createClient();
	const account: Account | unknown = import.meta.env.VITE_FAKE === "1" ? undefined : await client.api.getAccount({}).catch((error: unknown) => error);
	const signedIn = account && !(account instanceof Error) ? (account as Account) : undefined;
	const signInOptions = () => fetch("/auth/options").then((response) => response.json() as Promise<SignInOptions>).catch(() => undefined);
	const signsIn = location.pathname === "/signin" || (account instanceof ApiError && account.status === 401);
	if (signsIn || (signedIn && !signedIn.handle)) searchKeyWasPressed();
	if (signsIn) {
		new UnsentMessages().forget();
		show(<SignIn options={await signInOptions()} />);
	} else if (signedIn && !signedIn.handle) show(<ChooseHandle api={client.api} suggestion={suggestHandle(signedIn.name)} mailDomain={(await signInOptions())?.mailDomain} />);
	else {
		show(<BotsApp api={client.api} connect={client.connect} accountId={signedIn?.id ?? client.fakeAccountId} platform="web" />);
		if (signedIn) void renewDevicePush(client.api, signedIn.id).catch((error: unknown) => console.error("notifications on this device", error));
	}
}
