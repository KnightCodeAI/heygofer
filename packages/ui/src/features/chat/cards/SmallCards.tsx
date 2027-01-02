import type { Card } from "@heygofer/protocol";
import type { SecretAnswer } from "../../../shared/cards.ts";
import { Hash, KeyRound, Settings2, Wand2 } from "../../../primitives/icons/index.ts";
import { useRef, useState } from "react";
import { Button } from "../../../primitives/Button.tsx";
import { Input } from "../../../primitives/Input.tsx";
import { Checkbox } from "../../../primitives/Checkbox.tsx";

export function SettingsChangeCard({
	card,
	onUndo,
}: {
	card: Extract<Card, { type: "settings-change" }>;
	onUndo: () => void;
}) {
	return (
		<div className="kb-msg-card" role="group" aria-label={`Changed ${card.field}`}>
			<section className="kb-msg-card__surface">
				<div className="kb-connect-card">
					<span className="kb-tool-icon kb-tool-icon--soft" aria-hidden>
						<Settings2 size={20} strokeWidth={1.75} />
					</span>
					<div className="kb-connect-card__text">
						<p className="kb-connect-card__name">
							{card.undone ? "Undone: " : "Changed "}
							{card.field}
						</p>
						<div className="kb-connect-card__description">
							{card.before} → {card.after}
						</div>
					</div>
					{!card.undone && card.change !== undefined && (
						<Button variant="secondary" onClick={onUndo}>
							Undo
						</Button>
					)}
				</div>
			</section>
		</div>
	);
}

const hostOf = (origin: string) => {
	try {
		return new URL(origin).host;
	} catch {
		return origin;
	}
};

export function SecretRequestCard({
	card,
	onAnswer,
}: {
	card: Extract<Card, { type: "secret-request" }>;
	onAnswer: (answer: SecretAnswer | undefined) => Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	const sending = useRef(false);
	const [value, setValue] = useState("");
	const [username, setUsername] = useState("");
	const [once, setOnce] = useState(false);
	const open = card.state === "open";
	const host = hostOf(card.origin);
	const title = card.kind === "login" ? `Sign in to ${host}` : card.kind === "code" ? `Code for ${host}` : card.name;
	const closed: Record<Exclude<typeof card.state, "open">, string> = {
		saved: "Saved to your vault",
		once: card.kind === "code" ? "Sent to the page" : "For this task only",
		dismissed: "Dismissed",
		chosen: `Using “${card.chose ?? "a saved login"}”`,
		myself: "You're signing in on the screen",
	};
	const answer = async (given: SecretAnswer | undefined) => {
		if (sending.current) return;
		sending.current = true;
		setBusy(true);
		try {
			await onAnswer(given);
		} finally {
			sending.current = false;
			setBusy(false);
		}
	};
	const submit = () => {
		if (!value) return;
		void answer({ value, ...(card.kind === "login" ? { username } : {}), ...(once ? { once } : {}) });
	};
	return (
		<div className="kb-msg-card" role="group" aria-label={title}>
			<section className="kb-msg-card__surface">
				<div className="kb-connect-card">
					<span className="kb-tool-icon kb-tool-icon--soft" aria-hidden>
						{card.kind === "code" ? <Hash size={20} strokeWidth={1.75} /> : <KeyRound size={20} strokeWidth={1.75} />}
					</span>
					<div className="kb-connect-card__text">
						<p className="kb-connect-card__name">{title}</p>
						<div className="kb-connect-card__description">
							{open
								? card.kind === "login" || card.kind === "code"
									? "Goes straight into the page. The bot never sees it."
									: `For ${card.origin}`
								: closed[card.state as Exclude<typeof card.state, "open">]}
						</div>
					</div>
				</div>
				{open && card.kind === "login" && (card.saved?.length ?? 0) > 0 && (
					<div className="kb-secret-saved" role="group" aria-label="Saved logins">
						<span className="kb-secret-saved__label">Use a saved login</span>
						{card.saved!.map((login) => (
							<Button
								key={login.id}
								variant="secondary"
								disabled={busy}
								onClick={() => void answer({ savedId: login.id })}
							>
								{login.name}
							</Button>
						))}
					</div>
				)}
				{open && (
					<form
						className={card.kind === "login" ? "kb-card-actions kb-secret-form" : "kb-card-actions"}
						onSubmit={(event) => {
							event.preventDefault();
							submit();
						}}
					>
						{card.kind === "login" && (
							<Input
								autoComplete="off"
								aria-label="Username or email"
								placeholder="Username or email"
								value={username}
								onChange={(e) => setUsername(e.target.value)}
							/>
						)}
						<Input
							type={card.kind === "code" ? "text" : "password"}
							autoComplete={card.kind === "code" ? "one-time-code" : "off"}
							inputMode={card.kind === "code" ? "numeric" : undefined}
							aria-label={card.kind === "login" ? "Password" : card.kind === "code" ? "Code" : `${card.name} value`}
							placeholder={
								card.kind === "login" ? "Password" : card.kind === "code" ? "The code you were sent" : "Paste the value"
							}
							value={value}
							onChange={(e) => setValue(e.target.value)}
						/>
						<div className="kb-secret-buttons">
							{card.kind === "login" && (
								<Button variant="subtle" disabled={busy} onClick={() => void answer({ myself: true })}>
									I'll sign in myself
								</Button>
							)}
							<Button variant="secondary" disabled={busy} onClick={() => void answer(undefined)}>
								Dismiss
							</Button>
							<Button variant="primary" type="submit" disabled={!value || busy}>
								{busy ? "Sending…" : card.kind === "login" ? "Sign in" : card.kind === "code" ? "Send code" : "Save"}
							</Button>
						</div>
					</form>
				)}
				{open && card.kind !== "code" && (
					<label className="kb-recipe__check kb-secret-once">
						<Checkbox checked={once} onCheckedChange={(checked) => setOnce(checked)} />
						<span>For this task only: deleted from the vault when the task ends</span>
					</label>
				)}
			</section>
		</div>
	);
}

export function RunSetupCard({ card, onRun }: { card: Extract<Card, { type: "run-setup" }>; onRun: () => void }) {
	return (
		<div className="kb-msg-card" role="group" aria-label="Run setup">
			<section className="kb-msg-card__surface">
				<div className="kb-connect-card">
					<span className="kb-tool-icon kb-tool-icon--soft" aria-hidden>
						<Wand2 size={20} strokeWidth={1.75} />
					</span>
					<div className="kb-connect-card__text">
						<p className="kb-connect-card__name">Set this bot up</p>
						<div className="kb-connect-card__description">Runs the "{card.skill}" skill that came with it</div>
					</div>
					<Button variant="primary" onClick={onRun}>
						Run setup
					</Button>
				</div>
			</section>
		</div>
	);
}
