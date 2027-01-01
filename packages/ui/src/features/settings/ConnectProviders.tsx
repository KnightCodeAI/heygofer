import type { ProviderConnection, SignInState } from "@heygofer/protocol";
import { providerMark } from "../../shared/models/provider-marks.ts";
import { Search } from "../../primitives/icons/index.ts";
import { useRef, useState } from "react";
import { useEscapeLayer } from "../../framework/escape.ts";
import { useDesktopHost } from "../../framework/platform.ts";
import { Button } from "../../primitives/Button.tsx";
import { Confirm } from "../../primitives/Confirm.tsx";
import { Input } from "../../primitives/Input.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { answerInTime, useResource, useStore } from "../../client/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";
import { useInterval } from "../../framework/hooks.ts";

const STATUS: Record<ProviderConnection["status"], string> = {
	connected: "Connected",
	reconnect: "Reconnect needed",
	available: "Not connected",
	unavailable: "Not available yet",
};

const ABOUT: Record<string, string> = {
	agentrouter: "A gateway: one key for models from several labs.",
	"amazon-bedrock": "Models from several labs through your AWS account.",
	"ant-ling": "Ant Group's Ling models.",
	anthropic: "Claude models. Sign in with a Claude subscription, or use an API key.",
	azure: "OpenAI models deployed in your own Azure account.",
	baseten: "Open-weight models hosted by Baseten.",
	cerebras: "Open-weight models on Cerebras' fast inference.",
	"cloudflare-ai-gateway": "Other providers' models, routed through your Cloudflare AI Gateway.",
	"cloudflare-workers-ai": "Open-weight models running on Cloudflare's network.",
	deepseek: "DeepSeek's own models.",
	fireworks: "Open-weight models hosted by Fireworks AI.",
	"github-copilot": "The models in your GitHub Copilot subscription.",
	google: "Gemini models through Google AI Studio.",
	"google-vertex": "Gemini and partner models through your Google Cloud project.",
	groq: "Open-weight models on Groq's fast inference.",
	huggingface: "Open models through Hugging Face's inference router.",
	"kimi-coding": "Kimi models from a Kimi For Coding subscription.",
	meta: "Meta's Llama models.",
	minimax: "MiniMax's models.",
	"minimax-cn": "MiniMax's models, China endpoint.",
	mistral: "Mistral's models.",
	moonshotai: "Moonshot AI's Kimi models.",
	"moonshotai-cn": "Moonshot AI's Kimi models, China endpoint.",
	nvidia: "Models hosted in NVIDIA's API catalog.",
	openai: "GPT models. A ChatGPT subscription signs in from the desktop app.",
	"openai-codex": "The older ChatGPT subscription sign-in, kept for existing setups.",
	opencode: "OpenCode Zen: hosted models from several labs.",
	"opencode-go": "OpenCode Go: hosted models from several labs.",
	openrouter: "A gateway: one key for models from many providers.",
	"qwen-token-plan": "Qwen models on an Alibaba Cloud token plan.",
	"qwen-token-plan-cn": "Qwen models on an Alibaba Cloud token plan, China endpoint.",
	"qwen-token-plan-individual": "Qwen models on an individual Alibaba Cloud token plan.",
	together: "Open-weight models hosted by Together AI.",
	typesafe: "Safety classifier models, not chat models.",
	"vercel-ai-gateway": "A gateway: one key for models from many providers, through Vercel.",
	xai: "Grok models from xAI.",
	xiaomi: "Xiaomi's MiMo models.",
	"xiaomi-token-plan-ams": "Xiaomi's MiMo models on a token plan, Amsterdam endpoint.",
	"xiaomi-token-plan-cn": "Xiaomi's MiMo models on a token plan, China endpoint.",
	"xiaomi-token-plan-sgp": "Xiaomi's MiMo models on a token plan, Singapore endpoint.",
	zai: "Z.AI's GLM models.",
	"zai-coding-cn": "Z.AI's GLM models on a coding plan, China endpoint.",
};

export function ConnectProviders() {
	const store = useStore();
	const { data, error, reload } = useResource("providers", (api) => api.listProviders({}));
	const [query, setQuery] = useState("");
	const refresh = () => {
		store.reload("providers");
		store.reload("models");
		store.reload("account");
	};
	const needle = query.trim().toLowerCase();
	const shown = (data?.providers ?? []).filter(
		(p) => !needle || `${p.name} ${ABOUT[p.provider] ?? ""}`.toLowerCase().includes(needle),
	);
	const isConnected = (p: ProviderConnection) => p.status === "connected" || p.status === "reconnect";
	const groups = [
		{ title: "Connected", items: shown.filter(isConnected) },
		{
			title: "Subscription sign-ins",
			hint: "Sign in with an account you already have.",
			items: shown.filter((p) => !isConnected(p) && p.signIn),
		},
		{
			title: "API keys",
			hint: "Pay per use on the provider's own account. Keys are kept in your vault.",
			items: shown.filter((p) => !isConnected(p) && !p.signIn),
		},
	];
	const row = (provider: ProviderConnection) => (
		<ProviderRow key={provider.provider} provider={provider} onChange={refresh} />
	);
	return (
		<>
			<SettingsSection
				hint="Connect one or more; each provider bills you directly. Pick models for bots under General."
				action={
					<label className="kb-vault__search">
						<Search size={14} aria-hidden />
						<input
							type="search"
							aria-label="Search providers"
							placeholder="Search providers"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
						/>
					</label>
				}
			>
				{data ? (
					shown.length === 0 && <p className="kb-set-section__hint kb-vault__empty">No providers match.</p>
				) : (
					<NotLoaded error={error} onRetry={reload} />
				)}
			</SettingsSection>
			{groups.map(
				(group) =>
					group.items.length > 0 && (
						<SettingsSection key={group.title} title={group.title} hint={group.hint}>
							<SettingsCard>{group.items.map(row)}</SettingsCard>
						</SettingsSection>
					),
			)}
			<SettingsSection title="How providers work">
				<SettingsCard>
					<SettingsRow
						first
						title="Your accounts, your bill"
						hint="Bots run on the provider accounts you connect here. The provider bills you directly; HeyGofer adds nothing to model costs."
					/>
					<SettingsRow
						title="Shared by every bot"
						hint="A connection belongs to your account, so all your bots use it. Disconnecting stops them all at once."
					/>
					<SettingsRow
						title="Sign-in or API key"
						hint="A sign-in uses a subscription you have (such as Claude or ChatGPT) and is kept fresh for you. An API key bills per use. Some sign-ins open only in the desktop app."
					/>
				</SettingsCard>
			</SettingsSection>
		</>
	);
}

function ProviderTile({ provider, name }: { provider: string; name: string }) {
	const mark = providerMark(provider);
	return (
		<span className="kb-providers__mark" data-logo={mark ? "" : undefined} aria-hidden="true">
			{mark ? (
				<svg viewBox="0 0 24 24" fill="currentColor">
					{mark.map((path) => (
						<path
							key={path.d}
							d={path.d}
							fillRule={path.evenodd ? "evenodd" : undefined}
							clipRule={path.evenodd ? "evenodd" : undefined}
							opacity={path.opacity}
						/>
					))}
				</svg>
			) : (
				name.slice(0, 1).toUpperCase()
			)}
		</span>
	);
}

const CANCELLED = new Error("Sign-in cancelled");

function ProviderRow({ provider, onChange }: { provider: ProviderConnection; onChange: () => void }) {
	const store = useStore();
	const toast = useToast();
	const desktop = useDesktopHost();
	const failed = (error: unknown) =>
		toast({
			text: `${provider.name} did not connect`,
			detail: error instanceof Error ? error.message : undefined,
			tone: "error",
		});
	const [key, setKey] = useState("");
	const [settings, setSettings] = useState<Record<string, string>>({});
	const [signingIn, setSigningIn] = useState(false);
	const [adding, setAdding] = useState(false);
	const [saving, setSaving] = useState(false);
	const sending = useRef(false);
	const [confirming, setConfirming] = useState(false);
	const [step, setStep] = useState<SignInState>();
	const [code, setCode] = useState("");
	const asking = useRef<{ resolve(value: string): void; reject(error: Error): void }>(undefined);
	const ask = (question: NonNullable<SignInState["question"]>) =>
		new Promise<string>((resolve, reject) => {
			asking.current = { resolve, reject };
			setStep({ status: "waiting", question });
		});
	const show = (next: SignInState) => {
		setStep(next.status === "waiting" ? next : undefined);
		if (next.status === "connected") onChange();
		if (next.status === "failed") failed(new Error(next.error ?? "the sign-in did not finish"));
		if (next.status === "idle") failed(new Error("the sign-in stopped, so start it again"));
	};
	const waiting = step !== undefined;
	useInterval(
		() => void store.api.readSignIn({ provider: provider.provider }).then(show, failed),
		waiting && !desktop ? 2000 : null,
	);
	const connected = provider.status === "connected";
	const reconnect = provider.status === "reconnect";
	const about = ABOUT[provider.provider];
	const fields = provider.fields ?? [];
	const ready = key && fields.every((field) => field.optional || settings[field.name]);
	const canSignIn = provider.signIn && (desktop || provider.webSignIn);
	const desktopOnly = provider.signIn && !canSignIn && !connected;
	const takesKey = provider.kind === "api_key" && !connected && provider.status !== "unavailable";
	const closeKey = () => {
		setAdding(false);
		setKey("");
		setSettings({});
	};
	useEscapeLayer(() => {
		if (!saving) closeKey();
	}, adding && !step);
	const startSignIn = () => {
		setSigningIn(true);
		const started = desktop
			? desktop.connectProvider(provider.provider, ask).then(onChange)
			: store.api.beginSignIn({ provider: provider.provider }).then(show);
		void started
			.catch((error: unknown) => error !== CANCELLED && failed(error))
			.finally(() => {
				setSigningIn(false);
				if (!asking.current) return;
				asking.current = undefined;
				setStep(undefined);
			});
	};
	let actions;
	if (step) actions = undefined;
	else if (connected)
		actions = (
			<Button variant="subtle" size="sm" onClick={() => setConfirming(true)}>
				Disconnect
			</Button>
		);
	else if (provider.status === "unavailable") actions = <span className="kb-prov__muted">Not available yet</span>;
	else
		actions = (
			<>
				{takesKey && !adding && (
					<Button variant={canSignIn ? "subtle" : "secondary"} size="sm" onClick={() => setAdding(true)}>
						Add key
					</Button>
				)}
				{canSignIn && (
					<Button variant="secondary" size="sm" disabled={signingIn} onClick={startSignIn}>
						{signingIn ? (desktop ? "Waiting for the browser…" : "Starting…") : "Sign in"}
					</Button>
				)}
				{provider.kind !== "api_key" && !provider.signIn && (
					<Button
						variant="secondary"
						size="sm"
						onClick={() => void store.api.connectProvider({ provider: provider.provider }).then(onChange, failed)}
					>
						{reconnect ? "Reconnect" : "Connect"}
					</Button>
				)}
			</>
		);
	return (
		<div className="kb-prov" data-provider={provider.provider} data-open={adding || step ? "" : undefined}>
			<div className="kb-prov__head">
				<ProviderTile provider={provider.provider} name={provider.name} />
				<div className="kb-prov__copy">
					<div className="kb-prov__title">
						<span>{provider.name}</span>
						{(connected || reconnect) && (
							<span className="kb-prov__badge" data-status={provider.status}>
								{STATUS[provider.status]}
							</span>
						)}
					</div>
					{about && <span className="kb-prov__about">{about}</span>}
					{provider.note && <span className="kb-prov__note">{provider.note}</span>}
					{desktopOnly && <span className="kb-prov__note">Subscription sign-in opens in the desktop app.</span>}
				</div>
				{actions && <div className="kb-prov__actions">{actions}</div>}
			</div>
			{adding && !step && (
				<form
					className="kb-prov__panel"
					onSubmit={(event) => {
						event.preventDefault();
						if (!ready || sending.current) return;
						sending.current = true;
						setSaving(true);
						const kept = store.api
							.connectProvider({ provider: provider.provider, apiKey: key, env: settings })
							.then(closeKey);
						void answerInTime(kept, onChange)
							.then(onChange, failed)
							.finally(() => {
								sending.current = false;
								setSaving(false);
							});
					}}
				>
					{fields.map((field) => (
						<label key={field.name} className="kb-prov__field">
							<span>{field.optional ? `${field.label} (optional)` : field.label}</span>
							<Input
								aria-label={`${provider.name} ${field.label}`}
								value={settings[field.name] ?? ""}
								onChange={(e) => setSettings({ ...settings, [field.name]: e.target.value })}
							/>
						</label>
					))}
					<label className="kb-prov__field">
						<span>API key</span>
						<Input
							type="password"
							autoComplete="off"
							autoFocus
							aria-label={`${provider.name} API key`}
							placeholder={`Paste your ${provider.name} key`}
							value={key}
							onChange={(e) => setKey(e.target.value)}
						/>
					</label>
					<div className="kb-prov__panel-foot">
						<span className="kb-prov__muted">Kept in your vault. Billed per use by {provider.name}.</span>
						<div className="kb-prov__panel-buttons">
							<Button variant="subtle" size="sm" disabled={saving} onClick={closeKey}>
								Cancel
							</Button>
							<Button variant="primary" size="sm" type="submit" disabled={!ready || saving}>
								{saving ? "Checking the key…" : "Save key"}
							</Button>
						</div>
					</div>
				</form>
			)}
			{step && (
				<div className="kb-prov__panel">
					{step.instructions && <span className="kb-prov__about">{step.instructions}</span>}
					{step.url && (
						<a href={step.url} target="_blank" rel="noopener noreferrer" className="kb-prov__link">
							Open {provider.name} sign-in
						</a>
					)}
					{step.code && (
						<code className="kb-providers__code" aria-label="Code to enter">
							{step.code}
						</code>
					)}
					{step.question && <span className="kb-prov__about">{step.question.message}</span>}
					{(step.needsCode || step.question) && (
						<form
							className="kb-prov__inline"
							onSubmit={(event) => {
								event.preventDefault();
								if (step.needsCode && !code) return;
								const answering = asking.current;
								asking.current = undefined;
								if (answering) {
									setStep(undefined);
									answering.resolve(code);
								} else void store.api.answerSignIn({ provider: provider.provider, value: code }).then(show, failed);
								setCode("");
							}}
						>
							<Input
								autoComplete="off"
								autoFocus={!!step.question}
								aria-label={
									step.question ? `${provider.name}: ${step.question.message}` : `${provider.name} sign-in code`
								}
								placeholder={step.question ? step.question.placeholder : "Paste the code"}
								value={code}
								onChange={(e) => setCode(e.target.value)}
							/>
							<Button variant="primary" size="sm" type="submit" disabled={step.needsCode && !code}>
								Continue
							</Button>
						</form>
					)}
					<div className="kb-prov__panel-foot">
						<span className="kb-prov__muted">Waiting for you to finish signing in…</span>
						<Button
							variant="subtle"
							size="sm"
							onClick={() => {
								setStep(undefined);
								const answering = asking.current;
								asking.current = undefined;
								if (answering) answering.reject(CANCELLED);
								else void store.api.cancelSignIn({ provider: provider.provider }).catch(failed);
							}}
						>
							Cancel
						</Button>
					</div>
				</div>
			)}
			{confirming && (
				<Confirm
					danger
					title={`Disconnect ${provider.name}?`}
					action="Disconnect"
					pending="Disconnecting…"
					onConfirm={() => store.api.disconnectProvider({ provider: provider.provider }).then(onChange)}
					onClose={() => setConfirming(false)}
				>
					Every bot stops using {provider.name} at once. You can connect it again later.
				</Confirm>
			)}
		</div>
	);
}
