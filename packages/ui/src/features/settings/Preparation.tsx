import type { PreparationSettings } from "@heygofer/protocol";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Toggle } from "../../primitives/Toggle.tsx";
import { useResource, useStore, useTyped } from "../../client/store.ts";
import {
	NotLoaded,
	SettingsCard,
	SettingsNote,
	SettingsRow,
	SettingsSection,
} from "../../primitives/settings-parts.tsx";

const RESOURCE = "preparation-settings";

export function Preparation() {
	const store = useStore();
	const { data, error, reload } = useResource(RESOURCE, (api) => api.getPreparationSettings({}));
	const [rule, setRule, keepRule] = useTyped(
		"preparation-rule",
		data?.settings.rule ?? "",
		store.confirmed<NonNullable<typeof data>>(RESOURCE)?.settings.rule ?? "",
	);
	const [allowance, setAllowance] = useState<string>();
	const change = (patch: (now: PreparationSettings) => Partial<PreparationSettings>) =>
		store.save<NonNullable<typeof data>>(
			RESOURCE,
			(now) => ({ ...now, settings: { ...now.settings, ...patch(now.settings) } }),
			(_, now) => store.api.updatePreparationSettings(patch(now.settings)),
		);
	const save = (patch: Partial<PreparationSettings>) => void change(() => patch);
	const saveQuiet = (patch: Partial<PreparationSettings["quietHours"]>) =>
		void change((now) => ({ quietHours: { ...now.quietHours, ...patch } }));
	if (!data) return <NotLoaded error={error} onRetry={reload} />;
	const { settings, spentUsd } = data;
	const quiet = settings.quietHours;
	return (
		<>
			<SettingsSection hint="Bots with Automatic preparation on read their apps on their own, prepare drafts for things that need you, and nudge you when one is worth an interruption. Turn it on in each bot's settings.">
				<SettingsCard>
					<SettingsRow
						first
						title="Pause preparation"
						hint="Stops source checks, nudges and the tasks preparation would start. Routines and your own chats keep running."
						control={
							<Toggle
								label="Pause preparation"
								checked={settings.paused}
								onCheckedChange={(paused) => save({ paused })}
							/>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection
				title="What to watch for"
				hint="In your own words. Without it, bots prepare only for clear open needs."
			>
				<SettingsNote
					label="What to watch for"
					rows={3}
					maxLength={2000}
					placeholder="Flag any invoice that is overdue. Tell me when a client asks for a meeting."
					value={rule}
					saved={settings.rule}
					onChange={setRule}
					onSave={() =>
						void keepRule(
							rule,
							change(() => ({ rule: rule.trim() })),
						)
					}
				/>
			</SettingsSection>
			<SettingsSection
				title="Quiet hours"
				hint="Nudges wait until they end, unless something important is due before then."
			>
				<SettingsCard>
					<SettingsRow
						title="Quiet hours"
						control={
							<Toggle
								label="Quiet hours"
								checked={quiet.enabled}
								onCheckedChange={(enabled) => saveQuiet({ enabled })}
							/>
						}
					/>
					{quiet.enabled && (
						<SettingsRow
							title="From and to"
							hint="In your account's time zone."
							control={
								<div className="kb-set-inline">
									<input
										type="time"
										aria-label="Quiet hours start"
										value={quiet.start}
										onChange={(event) => event.target.value && saveQuiet({ start: event.target.value })}
									/>
									<input
										type="time"
										aria-label="Quiet hours end"
										value={quiet.end}
										onChange={(event) => event.target.value && saveQuiet({ end: event.target.value })}
									/>
								</div>
							}
						/>
					)}
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Monthly allowance" hint="What automatic preparation may spend each month, in US dollars.">
				<SettingsCard>
					<SettingsRow
						title="Allowance"
						hint={`Spent this month: $${spentUsd.toFixed(2)}`}
						control={
							<div className="kb-set-inline">
								<Input
									aria-label="Monthly allowance in US dollars"
									type="number"
									min={0}
									max={1000}
									step={1}
									value={allowance ?? String(settings.allowanceUsd)}
									onChange={(event) => setAllowance(event.target.value)}
								/>
								{allowance !== undefined &&
									Number(allowance) !== settings.allowanceUsd &&
									Number.isFinite(Number(allowance)) && (
										<Button
											variant="primary"
											size="sm"
											onClick={() => save({ allowanceUsd: Math.min(1000, Math.max(0, Number(allowance))) })}
										>
											Save
										</Button>
									)}
							</div>
						}
					/>
				</SettingsCard>
			</SettingsSection>
		</>
	);
}
