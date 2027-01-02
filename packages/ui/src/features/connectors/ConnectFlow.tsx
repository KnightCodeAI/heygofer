import type { CatalogEntry } from "@heygofer/protocol";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { usePlatform } from "../../framework/platform.ts";
import { useStore } from "../../client/store.ts";
import { signInWindow } from "./sign-in-window.ts";
import { USAGE_NOTE_MAX, UsageNote } from "./UsageNote.tsx";
import { Checkbox } from "../../primitives/Checkbox.tsx";
import { ClientIdFields, type ServerClient } from "./ClientIdFields.tsx";
import { KeyInputs, useKeyFields } from "./KeyFields.tsx";

export function ConnectFlow({
	entry,
	onConnected,
	onCancel,
}: {
	entry: CatalogEntry;
	onConnected: () => void;
	onCancel: () => void;
}) {
	const store = useStore();
	const [skills, setSkills] = useState(!entry.connection);
	const [note, setNote] = useState(entry.usageNote ?? "");
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	const [client, setClient] = useState<ServerClient>({ id: entry.signIn?.clientId ?? "", secret: "" });
	const [clientOpen, setClientOpen] = useState(entry.signIn?.clientId !== undefined);
	const [blocked, setBlocked] = useState<string>();
	const platform = usePlatform();
	const keys = useKeyFields(entry);
	const needsKey = keys.needed;
	const connect = async () => {
		// Opened now, inside the click: after the request below the browser would block it.
		const signIn = needsKey ? undefined : signInWindow();
		setBusy(true);
		setProblem(undefined);
		try {
			const result = await store.api.connectApp({
				appId: entry.id,
				skills,
				...keys.body(),
				...(entry.signIn && (client.id.trim() !== (entry.signIn.clientId ?? "") || client.secret)
					? { client: { id: client.id.trim(), ...(client.secret ? { secret: client.secret } : {}) } }
					: {}),
			});
			if (note !== (entry.usageNote ?? "")) await store.api.updateConnection({ appId: entry.id, usageNote: note });
			if (!result.authorizeUrl) signIn?.close();
			else if (!signIn?.go(result.authorizeUrl) && platform === "web") return setBlocked(result.authorizeUrl);
			onConnected();
		} catch (cause) {
			signIn?.close();
			setProblem(cause instanceof Error ? cause.message : "Could not connect. Try again.");
			setClientOpen(true);
			store.reload(`catalog:${entry.id}`);
		} finally {
			setBusy(false);
		}
	};
	const refusal = problem && (
		<p className="kb-create__error" role="alert">
			{problem}
		</p>
	);
	return (
		<div className="kb-connect-flow">
			{entry.skills.length > 0 && (
				<label className="kb-recipe__check">
					<Checkbox checked={skills} onCheckedChange={(checked) => setSkills(checked)} />
					<span>
						Add {entry.name}'s skills
						<span className="kb-connect-flow__skills">{entry.skills.map((s) => s.description).join(" · ")}</span>
					</span>
				</label>
			)}
			<KeyInputs entry={entry} keys={keys} />
			{entry.signIn && refusal}
			{entry.signIn && (
				<ClientIdFields
					client={client}
					onChange={setClient}
					callbackUrl={entry.signIn.callbackUrl}
					open={clientOpen}
					onOpenChange={setClientOpen}
				/>
			)}
			<div className="kb-settings__field">
				<div className="kb-settings__label">Usage note</div>
				<p className="kb-settings__hint">The bot always follows this when it uses {entry.name}.</p>
				<UsageNote value={note} onChange={setNote} />
			</div>
			{entry.notice && (
				<p className="kb-connect-flow__notice" data-testid="processor-notice">
					{entry.notice}
				</p>
			)}
			{!entry.signIn && refusal}
			{blocked && (
				<p className="kb-connect-flow__notice" role="alert" data-testid="sign-in-blocked">
					Your browser blocked the sign-in window.{" "}
					<a href={blocked} target="_blank" rel="noopener noreferrer" onClick={onConnected}>
						Continue to sign in
					</a>
				</p>
			)}
			<div className="kb-settings__row">
				<Button variant="secondary" onClick={onCancel}>
					Cancel
				</Button>
				<Button
					variant="primary"
					disabled={busy || note.length > USAGE_NOTE_MAX || !keys.ready}
					onClick={() => void connect()}
				>
					Connect {entry.name}
				</Button>
			</div>
		</div>
	);
}
