import { type Account, KEPT_OUT_MAX, keptOutAppName } from "@heygofer/protocol";
import { useState } from "react";
import { X } from "../../primitives/icons/index.ts";
import { useDesktopHost } from "../../framework/platform.ts";
import { Button } from "../../primitives/Button.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Toggle } from "../../primitives/Toggle.tsx";
import { withItem } from "../../framework/lists.ts";
import { useResource, useStore } from "../../client/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";
import { usePromise } from "../../framework/hooks.ts";

export function ThisComputer() {
	const desktop = useDesktopHost();
	const [chosen, setEnabled] = useState<boolean>();
	const initial = usePromise(() => desktop!.computerAccess.enabled(), desktop ? [desktop] : null).data;
	const enabled = chosen ?? initial;
	const [refusal, setRefusal] = useState<string>();
	const change = (next: boolean) => {
		setRefusal(undefined);
		desktop!.computerAccess
			.set(next)
			.then(setEnabled)
			.catch((error: Error) => setRefusal(error.message));
	};
	return (
		<>
			{desktop && enabled !== undefined && (
				<SettingsSection title="This computer" hint="Bots ask here before their first command in a session.">
					<SettingsCard>
						<SettingsRow
							first
							title="Let bots use this computer"
							hint="Commands run with your full access. There is no sandbox."
							control={<Toggle label="Let bots use this computer" checked={enabled} onCheckedChange={change} />}
						/>
						{refusal && (
							<div className="kb-set-pad kb-kept-out__problem" role="alert">
								{refusal}
							</div>
						)}
					</SettingsCard>
				</SettingsSection>
			)}
			<KeptOutApps />
		</>
	);
}

function KeptOutApps() {
	const store = useStore();
	const { data: account, error, reload } = useResource("account", (api) => api.getAccount({}));
	const [draft, setDraft] = useState("");
	const [problem, setProblem] = useState<string>();
	if (!account)
		return error ? (
			<SettingsSection title="Apps bots stay out of">
				<NotLoaded error={error} onRetry={reload} what="the apps you keep bots out of" />
			</SettingsSection>
		) : null;
	const apps = account.keptOutApps ?? [];
	const save = (app: string, on: boolean, typed = "") =>
		store
			.save<Account>(
				"account",
				(now) => ({ ...now, keptOutApps: withItem(now.keptOutApps ?? [], app, on) }),
				({ keptOutApps }) => store.api.updateAccount({ keptOutApps }),
			)
			.catch(() => {
				setDraft((draft) => draft || typed);
				setProblem("That did not save. Try again.");
			});
	const add = () => {
		const name = keptOutAppName(draft);
		if (!name) {
			setProblem("Use the app's name as Task Manager (Details tab) or Activity Monitor shows it, like slack or code.");
			return;
		}
		setProblem(undefined);
		setDraft("");
		if (apps.includes(name)) return;
		if (apps.length >= KEPT_OUT_MAX) {
			setProblem(`You can list up to ${KEPT_OUT_MAX} apps. Remove one first.`);
			return;
		}
		void save(name, true, draft);
	};
	return (
		<SettingsSection
			title="Apps bots stay out of"
			hint="When a bot works on your screen through the desktop app, it stops before acting in these apps and asks you to do that step."
		>
			<SettingsCard>
				<SettingsRow
					title="Always"
					hint="Terminals and script runners, system settings and security prompts, password managers, and HeyGofer itself."
				/>
				<div className="kb-set-pad kb-kept-out" data-ref="kept-out">
					<span className="kb-set-row__title">Also these</span>
					{apps.length > 0 ? (
						<ul className="kb-kept-out__list" aria-label="Apps you keep bots out of">
							{apps.map((app) => (
								<li key={app} className="kb-chip">
									<span className="kb-chip__label">{app}</span>
									<button
										type="button"
										className="kb-chip__remove"
										aria-label={`Let bots act in ${app} again`}
										onClick={() => void save(app, false)}
									>
										<X size={12} />
									</button>
								</li>
							))}
						</ul>
					) : (
						<span className="kb-set-row__hint">None yet. Add a chat app, your bank's app, or anything else.</span>
					)}
					<form
						className="kb-set-inline"
						onSubmit={(event) => {
							event.preventDefault();
							add();
						}}
					>
						<Input
							aria-label="App to keep bots out of"
							placeholder="slack"
							value={draft}
							onChange={(event) => {
								setDraft(event.target.value);
								setProblem(undefined);
							}}
						/>
						<Button size="sm" type="submit" disabled={!draft.trim()}>
							Add
						</Button>
					</form>
					{problem && (
						<span className="kb-kept-out__problem" role="alert">
							{problem}
						</span>
					)}
				</div>
			</SettingsCard>
		</SettingsSection>
	);
}
