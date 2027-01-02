import { type ApiClient, ApiError, checkName, safeNext } from "@heygofer/protocol";
import { answerInTime, Button, currentHref, Input, passkeyCredentialJson, passkeyRequestOptions, useTakenParam, viewParam } from "@heygofer/ui";
import { type FormEvent, useRef, useState } from "react";
import "./signin.css";

const next = () => safeNext(viewParam("next") ?? (location.pathname === "/signin" ? "/" : currentHref()));

const ERRORS = new Map([
	["state", "That sign-in expired. Try again."],
	["other_browser", "That sign-in was started in another tab or browser, or too long ago. Start again here."],
	["denied", "Sign-in was cancelled."],
	["unreachable", "That sign-in service did not answer. Try again, or sign in another way."],
	["email", "GitHub did not share your email address. Try again, or sign in another way."],
	["unverified", "Your email address on GitHub is not verified. Verify it on GitHub, then try again."],
	["profile", "We could not read your profile. Try again."],
	["signups_closed", "Registration is closed."],
	["closing", "This account is being deleted, so you can no longer sign in to it."],
]);

const UNAVAILABLE = "Sign-in is unavailable right now. Your details are kept; try again in a moment.";

const refusalText = (status: number, otherwise: string) => (status >= 500 ? UNAVAILABLE : status === 409 ? ERRORS.get("closing")! : otherwise);

const triesText = async (response: Response) => {
	const { retryAt } = (await response.json().catch(() => ({}))) as { retryAt?: number };
	if (!retryAt) return undefined;
	const time = new Date(Math.ceil(retryAt / 60_000) * 60_000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	return `Too many wrong codes. Ask for a new code after ${time}, or sign in another way.`;
};

export type SignInOptions = { github: boolean; google: boolean; mail: boolean; mailDomain?: string };

export function SignIn({ options = { github: true, google: true, mail: true } }: { options?: SignInOptions | undefined }) {
	const [email, setEmail] = useState("");
	const [code, setCode] = useState("");
	const [sentTo, setSentTo] = useState<string>();
	const [again, setAgain] = useState<"email" | "code">();
	const sent = sentTo !== undefined;
	const reason = useTakenParam("error", true);
	const [error, setError] = useState(() => ERRORS.get(reason ?? "") ?? "");
	const [busy, setBusy] = useState<"passkey" | "send" | "verify">();
	const pending = busy !== undefined;
	const codeField = useRef<HTMLInputElement>(null);
	const post = (path: string, body: unknown) =>
		fetch(path, { method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body) });
	const submit = async (which: "passkey" | "send" | "verify", work: () => Promise<void>) => {
		setError("");
		setAgain(undefined);
		setBusy(which);
		try {
			await work();
		} catch {
			setError("Could not reach HeyGofer. Check your connection and try again.");
		} finally {
			setBusy(undefined);
			const focused = document.activeElement;
			if (which !== "passkey" && (!focused || focused === document.body || focused.matches(":disabled"))) codeField.current?.focus();
		}
	};
	const sendCode = (event: { preventDefault: () => void }) => {
		event.preventDefault();
		void submit("send", async () => {
			const to = sentTo ?? email;
			const response = await post("/auth/email", { email: to });
			if (response.ok) {
				if (sent) setAgain("code");
				setCode("");
				setSentTo(to);
			}
			else if (response.status === 429) setError((await triesText(response)) ?? "Too many codes; wait a little.");
			else if (response.status === 403) setError(ERRORS.get("signups_closed")!);
			else if (response.status >= 500) setError(UNAVAILABLE);
			else setError("We could not send a code to that address.");
		});
	};
	const verify = (event: FormEvent) => {
		event.preventDefault();
		void submit("verify", async () => {
			const response = await post("/auth/email/verify", { email: sentTo, code: code.replace(/\D/g, ""), next: next() });
			if (!response.ok)
				return setError((response.status === 429 && (await triesText(response))) || refusalText(response.status, "That code is not right, or it expired."));
			const body = (await response.json().catch(() => ({}))) as { next?: string };
			location.assign(body.next ?? next());
		});
	};
	const oauth = (provider: "github" | "google") => location.assign(`/auth/${provider}?next=${encodeURIComponent(next())}`);
	const passkey = () => {
		if (!globalThis.PublicKeyCredential || !navigator.credentials)
			return setError("This browser cannot use passkeys. Continue with GitHub, Google or email instead.");
		void submit("passkey", async () => {
			const options: unknown = await (await post("/auth/passkey/options", {})).json();
			let credential: PublicKeyCredential | null;
			try {
				credential = (await navigator.credentials.get({ publicKey: passkeyRequestOptions(options) })) as PublicKeyCredential | null;
			} catch (failure) {
				return setError(
					failure instanceof DOMException && failure.name === "NotAllowedError"
						? "Passkey sign-in was cancelled."
						: "The passkey could not be used here. Try again, or continue with GitHub, Google or email.",
				);
			}
			if (!credential) return setError("Passkey sign-in was cancelled.");
			const response = await post("/auth/passkey", passkeyCredentialJson(credential));
			if (!response.ok)
				return setError(refusalText(response.status, "That passkey does not belong to an account here."));
			location.assign(next());
		});
	};
	return (
		<main className="kb-signin">
			<div className="kb-signin__card">
				<h1 className="kb-signin__title">Sign in to HeyGofer</h1>
				{error && (
					<p className="kb-signin__error" role="alert">
						{error}
					</p>
				)}
				{options.github && (
					<Button variant="primary" onClick={() => oauth("github")}>
						Continue with GitHub
					</Button>
				)}
				{options.google && <Button onClick={() => oauth("google")}>Continue with Google</Button>}
				<Button disabled={pending} onClick={passkey}>
					{busy === "passkey" ? "Waiting for your passkey…" : "Sign in with a passkey"}
				</Button>
				<div className="kb-signin__or">or</div>
				{sent ? (
					<form className="kb-signin__form" onSubmit={verify}>
						<label htmlFor="kb-signin-code">{options.mail ? `The code we sent to ${sentTo}` : `The code for ${sentTo}`}</label>
						{!options.mail && (
							<p className="kb-signin__hint">
								This server has no mail service set up, so the code is in the API's log, on a line starting “No mail service is set up”.
							</p>
						)}
						<Input ref={codeField} id="kb-signin-code" inputMode="numeric" autoComplete="one-time-code" autoFocus placeholder="6-digit code" required value={code} onChange={(event) => setCode(event.target.value)} />
						<Button type="submit" disabled={pending}>
							{busy === "verify" ? "Signing in…" : "Sign in"}
						</Button>
						<p className="kb-signin__hint" role="status">
							{again === "code" && `${options.mail ? "We sent a new code." : "There is a new code in the API's log."} The one before it no longer works.`}
						</p>
						<div className="kb-signin__links">
							<button type="button" className="kb-signin__link" disabled={pending} onClick={() => { setSentTo(undefined); setCode(""); setError(""); setAgain("email"); }}>
								Use a different email
							</button>
							<button type="button" className="kb-signin__link" disabled={pending} onClick={(event) => sendCode(event)}>
								{busy === "send" ? "Sending a new code…" : "Send a new code"}
							</button>
						</div>
					</form>
				) : (
					<form className="kb-signin__form" onSubmit={sendCode}>
						<label htmlFor="kb-signin-email">Email</label>
						<Input id="kb-signin-email" type="email" autoComplete="email" autoFocus={again === "email"} placeholder="you@example.com" required readOnly={busy === "send"} value={email} onChange={(event) => setEmail(event.target.value)} />
						<Button type="submit" disabled={pending}>
							{busy === "send" ? "Sending a code…" : options.mail ? "Email me a code" : "Get a code"}
						</Button>
					</form>
				)}
			</div>
		</main>
	);
}

export function Starting({ late }: { late?: boolean }) {
	return (
		<main className="kb-signin">
			<div className="kb-signin__card">
				<p className="kb-signin__hint" role="status">
					{late ? "HeyGofer is slow to answer. Check your connection, or try again." : "Loading…"}
				</p>
				{late && <Button onClick={() => location.reload()}>Try again</Button>}
			</div>
		</main>
	);
}

const HANDLE_RESULTS: Record<string, string> = {
	taken: "That handle is taken.",
	invalid: "Use 3 to 20 lowercase letters, digits and hyphens.",
	reserved: "That handle is reserved.",
};

export function ChooseHandle({ api, suggestion, mailDomain }: { api: ApiClient; suggestion: string; mailDomain?: string | undefined }) {
	const [handle, setHandle] = useState(suggestion);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const sending = useRef(false);
	const name = handle.trim();
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (sending.current) return;
		sending.current = true;
		setError("");
		setBusy(true);
		const goOn = () => location.assign(next() === "/handle" ? "/" : next());
		try {
			const { result } = await answerInTime(api.claimHandle({ handle: name, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }), (late) => late?.result === "ok" && goOn());
			if (result === "ok") return goOn();
			const own = result === "taken" && (await answerInTime(api.getAccount({}), () => undefined).catch(() => undefined))?.handle;
			if (own) setHandle(own);
			setError(own ? `Your handle is already ${own}. Press Continue to use it.` : HANDLE_RESULTS[result] ?? "That handle cannot be used.");
		} catch (failure) {
			setError(failure instanceof ApiError ? failure.message : "Something went wrong.");
		}
		sending.current = false;
		setBusy(false);
	};
	return (
		<main className="kb-signin">
			<form className="kb-signin__card" onSubmit={submit}>
				<h1 className="kb-signin__title">Choose your handle</h1>
				<p className="kb-signin__hint">
					{mailDomain ? `It is part of your bots' email addresses, such as ${checkName(name) === "ok" ? name : "you"}+scout@${mailDomain}.` : "It names your account, and it is yours alone on this server."}
				</p>
				<label htmlFor="kb-handle">Handle</label>
				<Input id="kb-handle" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={handle} onChange={(event) => { setHandle(event.target.value.toLowerCase()); setError(""); }} />
				{error && (
					<p className="kb-signin__error" role="alert">
						{error}
					</p>
				)}
				<Button variant="primary" type="submit" disabled={busy}>
					{busy ? "Saving…" : "Continue"}
				</Button>
			</form>
		</main>
	);
}

export function suggestHandle(name: string): string {
	const base = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 20);
	return base.length >= 3 ? base : "";
}
