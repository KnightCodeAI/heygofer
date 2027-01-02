import type { LocalModelServer } from "@heygofer/protocol";
import { CircleAlert, KeyRound, Plus } from "../../primitives/icons/index.ts";
import { StatusBadge } from "../../primitives/Feedback.tsx";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Input } from "../../primitives/Input.tsx";
import { answerInTime, useResource, useStore } from "../../client/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";
import { Checkbox } from "../../primitives/Checkbox.tsx";

const KEY = "local-models";
const said = (cause: unknown, fallback: string) => (cause instanceof Error && cause.message ? cause.message : fallback);

export function LocalModels() {
	const store = useStore();
	const { data, error, reload } = useResource(KEY, (api) => api.getLocalModels({}));
	const [editing, setEditing] = useState<LocalModelServer | "new">();
	const servers = data?.servers ?? [];
	const changed = (next: typeof data) => {
		store.set(KEY, () => next);
		store.reload("models");
	};
	return (
		<SettingsSection
			title="Local models"
			hint="Models running on your own computer with Ollama, LM Studio, llama.cpp or vLLM. Bots reach them through the HeyGofer desktop app, so it has to be open on that computer."
		>
			<NotLoaded error={data ? undefined : error} onRetry={reload} what="your local models" />
			<SettingsCard>
				{servers.map((server) => (
					<SettingsRow
						key={server.id}
						title={server.name}
						hint={[
							server.url.replace(/^http:\/\//, ""),
							server.models.length === 0
								? "No models chosen"
								: `${server.models.length} ${server.models.length === 1 ? "model" : "models"}`,
							data?.desktopOnline ? "Desktop app connected" : "Desktop app not connected",
						].join(" · ")}
						control={
							<span className="kb-set-inline">
								<Button variant="subtle" size="sm" onClick={() => setEditing(server)}>
									Edit
								</Button>
								<Button
									variant="subtle"
									size="sm"
									aria-label={`Remove ${server.name}`}
									onClick={() => void store.api.removeLocalServer({ id: server.id }).then(changed)}
								>
									Remove
								</Button>
							</span>
						}
					/>
				))}
				<SettingsRow
					title={!data ? "New server" : servers.length === 0 ? "No local model servers" : "Another server"}
					hint={data?.servers.length === 0 ? "Add one to use models that run on your own hardware." : undefined}
					control={
						<Button variant="subtle" size="sm" onClick={() => setEditing("new")}>
							<Plus size={14} aria-hidden /> Add a server
						</Button>
					}
				/>
			</SettingsCard>
			{editing && (
				<LocalServerDialog
					server={editing === "new" ? undefined : editing}
					onClose={() => setEditing(undefined)}
					onSaved={(next) => {
						changed(next);
						setEditing(undefined);
					}}
				/>
			)}
		</SettingsSection>
	);
}

type Found = { state: "idle" } | { state: "looking" } | { state: "failed"; text: string };

function LocalServerDialog({
	server,
	onClose,
	onSaved,
}: {
	server: LocalModelServer | undefined;
	onClose: () => void;
	onSaved: (next: { servers: LocalModelServer[]; desktopOnline: boolean }) => void;
}) {
	const store = useStore();
	const [name, setName] = useState(server?.name ?? "");
	const [url, setUrl] = useState(server?.url ?? "");
	const [key, setKey] = useState("");
	const [context, setContext] = useState(String(server?.contextWindow ?? 32768));
	const [known, setKnown] = useState<string[]>(server?.models ?? []);
	const [chosen, setChosen] = useState<string[]>(server?.models ?? []);
	const [seeing, setSeeing] = useState<string[]>(server?.vision ?? []);
	const [typed, setTyped] = useState("");
	const [found, setFound] = useState<Found>({ state: "idle" });
	const [error, setError] = useState<string>();
	const [saving, setSaving] = useState(false);

	const address = url.trim();
	const tokens = Number(context);
	const complete = address !== "" && name.trim() !== "" && tokens >= 2048;
	const find = async () => {
		setFound({ state: "looking" });
		try {
			const { models } = await store.api.findLocalModels({
				url: address,
				...(key ? { key } : {}),
				...(server ? { id: server.id } : {}),
			});
			setKnown((current) => [...new Set([...current, ...models])]);
			setFound(
				models.length === 0
					? { state: "failed", text: "The server answered, but it lists no models yet." }
					: { state: "idle" },
			);
		} catch (cause) {
			setFound({ state: "failed", text: said(cause, "Could not reach the server.") });
		}
	};
	const addTyped = () => {
		const model = typed.trim();
		if (!model) return;
		setKnown((current) => [...new Set([...current, model])]);
		setChosen((current) => [...new Set([...current, model])]);
		setTyped("");
	};
	const save = async () => {
		setSaving(true);
		setError(undefined);
		try {
			onSaved(
				await answerInTime(
					store.api.saveLocalServer({
						...(server ? { id: server.id } : {}),
						name: name.trim(),
						url: address,
						...(key ? { key } : {}),
						models: known.filter((model) => chosen.includes(model)),
						vision: seeing.filter((model) => chosen.includes(model)),
						contextWindow: tokens,
					}),
					() => {
						store.reload(KEY);
						store.reload("models");
					},
				),
			);
		} catch (cause) {
			setError(said(cause, "Could not save the server."));
		} finally {
			setSaving(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !saving && onClose()}
			title={server ? `Edit ${server.name}` : "Add a local model server"}
			width={480}
			dataRef="local-server"
			footer={
				<>
					<Button
						variant="secondary"
						className="kb-add-server__test"
						disabled={address === "" || found.state === "looking" || saving}
						onClick={() => void find()}
					>
						Find models
					</Button>
					<Button variant="secondary" disabled={saving} onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" disabled={!complete || saving} onClick={() => void save()}>
						{saving ? "Saving…" : server ? "Save" : "Add server"}
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings kb-add-server">
				<label className="kb-settings__field">
					<span className="kb-settings__label">Address</span>
					<Input
						aria-label="Server address"
						placeholder="http://localhost:11434/v1"
						inputMode="url"
						autoComplete="off"
						spellCheck={false}
						value={url}
						onChange={(e) => setUrl(e.target.value)}
					/>
					<span className="kb-settings__hint">
						As the computer running the desktop app reaches it. It usually ends in /v1.
					</span>
				</label>
				<label className="kb-settings__field">
					<span className="kb-settings__label">Name</span>
					<Input
						aria-label="Server name"
						placeholder="Ollama on my PC"
						maxLength={60}
						value={name}
						onChange={(e) => setName(e.target.value)}
					/>
				</label>
				<label className="kb-settings__field">
					<span className="kb-settings__label">API key</span>
					<Input
						type="password"
						autoComplete="new-password"
						aria-label="API key"
						placeholder={server?.hasKey ? "Saved. Type a new one to replace it" : "Only if the server asks for one"}
						value={key}
						onChange={(e) => setKey(e.target.value)}
					/>
					<span className="kb-settings__hint">
						<KeyRound size={12} aria-hidden /> Sent only to this server. It is never shown again, and bots never see it.
					</span>
				</label>
				<label className="kb-settings__field">
					<span className="kb-settings__label">Context size (tokens)</span>
					<Input
						aria-label="Context size in tokens"
						inputMode="numeric"
						value={context}
						onChange={(e) => setContext(e.target.value.replace(/\D/g, ""))}
					/>
					<span className="kb-settings__hint">
						How much text the models here take at once. Match the server's own setting: too high and long chats fail.
					</span>
				</label>
				<div className="kb-settings__field">
					<span className="kb-settings__label">Models your bots may use</span>
					{known.length === 0 ? (
						<span className="kb-settings__hint">
							Press Find models to list what the server has, or type a model name.
						</span>
					) : (
						<ul className="kb-local-models" aria-label="Models on this server">
							{known.map((model) => (
								<li key={model}>
									<label>
										<Checkbox
											checked={chosen.includes(model)}
											onCheckedChange={(checked) =>
												setChosen((current) => (checked ? [...current, model] : current.filter((m) => m !== model)))
											}
										/>
										<span>{model}</span>
									</label>
									{chosen.includes(model) && (
										<label className="kb-local-models__vision">
											<Checkbox
												ariaLabel={`${model} reads images`}
												checked={seeing.includes(model)}
												onCheckedChange={(checked) =>
													setSeeing((current) => (checked ? [...current, model] : current.filter((m) => m !== model)))
												}
											/>
											<span>Reads images</span>
										</label>
									)}
								</li>
							))}
						</ul>
					)}
					<form
						className="kb-set-inline"
						onSubmit={(event) => {
							event.preventDefault();
							addTyped();
						}}
					>
						<Input
							aria-label="Model name"
							placeholder="A model name, such as llama3.1:8b"
							autoComplete="off"
							spellCheck={false}
							value={typed}
							onChange={(e) => setTyped(e.target.value)}
						/>
						<Button variant="subtle" size="sm" type="submit" disabled={!typed.trim()}>
							Add
						</Button>
					</form>
					<span className="kb-settings__hint">Bots work through tools, so pick models that support tool calling.</span>
				</div>
				{found.state === "looking" && (
					<p className="kb-server-status" role="status">
						<StatusBadge state="loading" size={14} /> Asking the server through the desktop app…
					</p>
				)}
				{(found.state === "failed" || error) && (
					<p className="kb-server-status" data-state="error" role="alert">
						<CircleAlert size={14} aria-hidden />
						<span>{error ?? (found.state === "failed" ? found.text : "")}</span>
					</p>
				)}
			</div>
		</Dialog>
	);
}
