import "@heygofer/ui/styles.css";
import "./app.css";
import { BotsApp, Button, type DesktopHost } from "@heygofer/ui";
import { StrictMode, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { host, signInToBots, signOutOfBots, useBotsState } from "./backend.ts";

const desktop: DesktopHost = {
	connectProvider: async (provider, ask) => {
		let step = await host().call("bots/connectProvider", { provider });
		while (step.question) {
			const ended = host()
				.call("bots/providerEnded", { provider })
				.then(() => Promise.reject(new Error("The sign-in ended before it was answered.")));
			ended.catch(() => undefined);
			step = await host().call("bots/answerProvider", {
				provider,
				value: await Promise.race([ask(step.question), ended]).catch(async (error: unknown) => {
					await host().call("bots/cancelProvider", { provider });
					throw error;
				}),
			});
		}
	},
	computerAccess: {
		enabled: async () => (await host().call("bots/computer", {})).enabled,
		set: async (enabled) => (await host().call("bots/setComputer", { enabled })).enabled,
	},
	signOut: signOutOfBots,
	openOnWeb: (path) =>
		void host()
			.call("bots/status", {})
			.then(({ origin }) => {
				if (origin === "fake") return;
				const page = new URL(path, origin);
				if (page.origin === new URL(origin).origin) window.open(page.href);
			}),
};

function App() {
	const state = useBotsState();
	const [waiting, setWaiting] = useState(false);
	const [error, setError] = useState<string>();
	const press = useRef(0);
	if (state.kind === "ready")
		return <BotsApp api={state.backend.api} connect={state.backend.connect} platform="desktop" desktop={desktop} />;
	if (state.kind === "loading") return null;
	const signIn = async () => {
		const mine = ++press.current;
		setWaiting(true);
		setError(undefined);
		try {
			await signInToBots();
		} catch (cause) {
			if (mine === press.current)
				setError(cause instanceof Error ? cause.message : "The sign-in did not finish.");
		} finally {
			if (mine === press.current) setWaiting(false);
		}
	};
	return (
		<main className="desktop-signin">
			<h1>Sign in to HeyGofer</h1>
			<p>
				{waiting
					? "Sign in on the page that opened in your browser; the app signs in once you have."
					: "Your browser opens to sign in; the app signs in once you have."}
			</p>
			<Button variant="primary" onClick={() => void signIn()}>
				{waiting ? "Open the browser again" : "Sign in"}
			</Button>
			{error && <p role="alert">{error}</p>}
		</main>
	);
}

createRoot(document.getElementById("root") as HTMLElement).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
