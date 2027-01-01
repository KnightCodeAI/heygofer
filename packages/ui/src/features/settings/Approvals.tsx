import { type ApprovalSettings, type Rule, ruleApplies, ruleText } from "@heygofer/protocol";
import { Plus, X } from "../../primitives/icons/index.ts";
import { useState } from "react";
import { ModelPicker, useModels } from "../../shared/models/ModelPicker.tsx";
import { Button } from "../../primitives/Button.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Toggle } from "../../primitives/Toggle.tsx";
import { useBots, useResource, useStore, useTyped } from "../../client/store.ts";
import {
	NotLoaded,
	SettingsCard,
	SettingsNote,
	SettingsRow,
	SettingsSection,
} from "../../primitives/settings-parts.tsx";
import { usePromise } from "../../framework/hooks.ts";
import { delay } from "../../framework/time.ts";

export function previewAction(
	settings: Pick<ApprovalSettings, "mode" | "allow" | "block" | "ask">,
	target: string,
): string {
	const value = target.trim();
	if (!value) return "";
	const action = { tool: value, target: value };
	const broad = (rule: Rule) => rule.target === undefined && rule.botId === undefined;
	const matches = (rule: Rule) => broad(rule) && ruleApplies(rule, action);
	const narrowed = settings.allow.filter((rule) => !broad(rule) && rule.kind === "tool" && rule.value === value);
	const also = narrowed.length
		? ` Always allow covers it for ${narrowed.map((rule) => rule.target ?? "one bot").join(", ")}.`
		: "";
	if (settings.block.some(matches)) return "Refused: it is on the Block list, in every mode.";
	if ((settings.ask ?? []).some(matches)) return "Asks first: it is on the Always ask list, in every mode.";
	if (settings.allow.some(matches)) return "Runs without asking: it is on the Always allow list.";
	if (settings.mode === "never")
		return "Runs without asking in runs you start; outside text still asks unless a routine's grant covers it.";
	if (settings.mode === "auto")
		return `The reviewer passes it if it fits what you asked; otherwise, or if unsure, it asks.${also}`;
	return `Asks first, since it changes something.${also}`;
}

const SETTINGS = "approval-settings";

export function Approvals() {
	const store = useStore();
	const { data, error, reload } = useResource(SETTINGS, (api) => api.getApprovalSettings({}));
	const models = useModels();
	const bots = useBots().data?.bots ?? [];
	const botName = (id: string) => bots.find((bot) => bot.id === id)?.name ?? "one bot";
	const [preview, setPreview] = useState("");
	const [rules, setRules, keepRules] = useTyped(
		"approval-rules",
		data?.rules ?? "",
		store.confirmed<ApprovalSettings>(SETTINGS)?.rules ?? "",
	);
	const save = (patch: (now: ApprovalSettings) => Partial<ApprovalSettings>) =>
		store.save<ApprovalSettings>(
			SETTINGS,
			(now) => ({ ...now, ...patch(now) }),
			(_, now) => store.api.updateApprovalSettings(patch(now)),
		);
	if (!data) return <NotLoaded error={error} onRetry={reload} />;
	return (
		<>
			<SettingsSection>
				<SettingsCard>
					<SettingsRow
						first
						title="Auto-Review"
						hint="A reviewer model passes actions that fit your request, else asks."
						control={
							<Toggle
								label="Auto-Review"
								dataRef="toggle"
								checked={data.mode === "auto"}
								onCheckedChange={(on) => void save(() => ({ mode: on ? "auto" : "ask" }))}
							/>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection
				title="Your rules"
				hint="In your own words, for every bot, chat and routine. A rule to ask first holds even in Never ask."
			>
				<SettingsNote
					label="Your rules"
					rows={4}
					maxLength={4000}
					placeholder={
						"Always ask before emailing anyone outside my company.\nNever spend more than $50 without asking."
					}
					value={rules}
					saved={data.rules ?? ""}
					onChange={setRules}
					onSave={() =>
						void keepRules(
							rules,
							save(() => ({ rules: rules.trim() })),
						)
					}
					saveLabel="Save rules"
				/>
			</SettingsSection>
			<RuleList
				title="Always allow"
				hint="These run without asking. Always allow on a card adds the action for that bot and target only."
				list="allow"
				rules={data.allow}
				botName={botName}
				onChange={(change) => save((now) => ({ allow: change(now.allow) }))}
			/>
			<RuleList
				title="Always ask"
				hint="These ask you first in every mode, even in Never ask or a routine's grant."
				list="ask"
				rules={data.ask ?? []}
				botName={botName}
				onChange={(change) => save((now) => ({ ask: change(now.ask ?? []) }))}
			/>
			<RuleList
				title="Block"
				hint="Refused without a card, in every mode."
				list="block"
				rules={data.block}
				botName={botName}
				onChange={(change) => save((now) => ({ block: change(now.block) }))}
			/>
			<SettingsSection title="More">
				<SettingsCard>
					{data.mode === "auto" && models.length > 0 && (
						<SettingsRow
							title="Reviewer model"
							hint="Asks you whenever it errors or is unsure."
							control={
								<ModelPicker
									label="Reviewer model"
									value={data.reviewer ?? null}
									onChange={(m) => m && void save(() => ({ reviewer: m }))}
								/>
							}
						/>
					)}
					{data.mode === "auto" && models.length > 1 && (
						<SettingsRow
							title="Backup reviewer"
							hint="Decides when the reviewer model does not answer. Without one, those actions ask you."
							control={
								<ModelPicker
									label="Backup reviewer"
									none="None"
									value={data.reviewerBackup ?? null}
									onChange={(m) =>
										void store.api
											.updateApprovalSettings({ reviewerBackup: m })
											.then(() => store.reload("approval-settings"))
									}
								/>
							}
						/>
					)}
					<SettingsRow
						title="Never ask"
						hint="Runs every action in runs you start. Outside text never gets more than a routine's grant."
						control={
							<Toggle
								label="Never ask"
								checked={data.mode === "never"}
								onCheckedChange={(on) => void save(() => ({ mode: on ? "never" : "ask" }))}
							/>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Preview" hint="Type a tool or a site to see what would happen.">
				<SettingsCard>
					<div className="kb-set-pad">
						<Input
							aria-label="Tool or site"
							placeholder="github.comment or https://example.com"
							value={preview}
							onChange={(e) => setPreview(e.target.value)}
						/>
						{preview.trim() && (
							<p className="kb-set-row__hint" role="status">
								{previewAction(data, preview)}
							</p>
						)}
					</div>
				</SettingsCard>
			</SettingsSection>
		</>
	);
}

export function ruleHint(rule: Rule, botName: (id: string) => string): string {
	const kind = rule.kind === "site" ? "Site" : "Tool";
	return rule.botId ? `${kind} · ${botName(rule.botId)} only` : `${kind} · every bot`;
}

const PLACE_WORDS = {
	refused: "refused",
	asks: "asked first",
	runs: "run without asking",
	mode: "left to your mode",
} as const;

function useReplay(
	list: "allow" | "ask" | "block",
	value: string,
	botName: (id: string) => string,
): string | undefined {
	const store = useStore();
	const trimmed = value.trim();
	const replay = usePromise(
		async (signal) => {
			await delay(400, signal);
			const kind = /^https?:\/\//.test(trimmed) ? "site" : "tool";
			const { checked, total, changed } = await store.api.replayApprovalRule({ list, rule: { kind, value: trimmed } });
			if (checked === 0) return "No actions in the last 30 days to check it against.";
			if (total === 0) return `It would not have changed any of the last ${checked} actions.`;
			const shown = changed
				.slice(0, 3)
				.map(
					(item) =>
						`"${item.title}" (${botName(item.botId)}): ${PLACE_WORDS[item.before]} → ${PLACE_WORDS[item.after]}`,
				)
				.join("; ");
			return `Over the last 30 days it would have changed ${total} of ${checked} actions: ${shown}${total > 3 ? "; and more" : ""}.`;
		},
		trimmed ? [store, list, trimmed] : null,
	);
	return trimmed && !replay.loading && replay.error === undefined ? replay.data : undefined;
}

function RuleList({
	title,
	hint,
	list,
	rules,
	botName,
	onChange,
}: {
	title: string;
	hint: string;
	list: "allow" | "ask" | "block";
	rules: Rule[];
	botName: (id: string) => string;
	onChange: (change: (rules: Rule[]) => Rule[]) => Promise<void>;
}) {
	const [adding, setAdding] = useState<"asked" | "refused">();
	const [value, setValue] = useState("");
	const replay = useReplay(list, adding ? value : "", botName);
	const add = () => {
		const trimmed = value.trim();
		if (!trimmed) return;
		const kind = /^https?:\/\//.test(trimmed) ? "site" : "tool";
		setValue("");
		setAdding(undefined);
		const rule: Rule = { id: `rule-${Date.now()}`, kind, value: trimmed };
		onChange((now) => [...now.filter((other) => other.id !== rule.id), rule]).catch((error: unknown) => {
			setValue((typed) => typed || trimmed);
			setAdding((open) => open ?? "refused");
			throw error;
		});
	};
	return (
		<SettingsSection
			title={title}
			hint={hint}
			action={
				<Button
					variant="secondary"
					size="sm"
					className="kb-set-add"
					data-ref="add-rule"
					aria-label={`Add rule to ${title}`}
					onClick={() => setAdding("asked")}
				>
					<Plus size={12} /> Add rule
				</Button>
			}
		>
			{rules.length === 0 && !adding && <p className="kb-set-section__hint">No rules yet.</p>}
			{(rules.length > 0 || adding) && (
				<SettingsCard>
					{rules.map((rule) => (
						<SettingsRow
							key={rule.id}
							title={ruleText(rule)}
							hint={ruleHint(rule, botName)}
							control={
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Remove ${ruleText(rule)}`}
									onClick={() => void onChange((now) => now.filter((r) => r.id !== rule.id))}
								>
									<X size={14} />
								</button>
							}
						/>
					))}
					{adding && (
						<form
							className="kb-set-pad kb-set-inline"
							onSubmit={(event) => {
								event.preventDefault();
								add();
							}}
						>
							<Input
								autoFocus={adding === "asked"}
								aria-label={`New ${title} rule`}
								placeholder="A tool name, or a site starting with https://"
								value={value}
								onChange={(e) => setValue(e.target.value)}
							/>
							<Button variant="primary" size="sm" type="submit" disabled={!value.trim()}>
								Add
							</Button>
						</form>
					)}
					{adding && replay && (
						<p className="kb-set-row__hint kb-set-pad" role="status" data-ref="rule-replay">
							{replay}
						</p>
					)}
				</SettingsCard>
			)}
		</SettingsSection>
	);
}
