import type { ModelRef } from "@heygofer/protocol";
import { ArrowDown, ArrowUp, X } from "../../primitives/icons/index.ts";
import { ModelPicker, modelKey, THINKING_LABELS, useModels } from "../../shared/models/ModelPicker.tsx";
import { Select } from "../../primitives/Select.tsx";
import { useResource, useStore } from "../../client/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";

const KEY = "backup-models";
const MAX = 5;
const BOTS_LEVEL = "bot";

export function BackupModels() {
	const store = useStore();
	const models = useModels();
	const { data, error, reload } = useResource(KEY, (api) => api.getBackupModels({}));
	if (models.length < 2) return null;
	if (!data)
		return (
			<SettingsSection title="Backup models">
				<NotLoaded error={error} onRetry={reload} what="your backup models" />
			</SettingsSection>
		);
	const backups = data.models;
	const save = async (next: ModelRef[]) => {
		store.set(KEY, () => ({ models: next }));
		await store.api.setBackupModels({ models: next });
		store.reload(KEY);
	};
	const move = (index: number, by: number) => {
		const next = [...backups];
		const [item] = next.splice(index, 1);
		next.splice(index + by, 0, item!);
		void save(next);
	};
	const nameOf = (model: { provider: string; modelId: string }) =>
		models.find((m) => modelKey(m) === modelKey(model))?.name ?? model.modelId;
	const levelsOf = (model: ModelRef) => models.find((m) => modelKey(m) === modelKey(model))?.thinking ?? [];
	const rest = models.filter((m) => !backups.some((b) => modelKey(b) === modelKey(m)));
	return (
		<SettingsSection
			title="Backup models"
			hint="When a bot's model does not answer, it carries on with the first of these that does. The chat says so."
		>
			<SettingsCard>
				{backups.map((model, index) => (
					<SettingsRow
						key={modelKey(model)}
						title={
							<>
								<span className="kb-backup__rank">{index + 1}</span> {nameOf(model)}
							</>
						}
						hint={model.provider.startsWith("local-") ? "On your computer" : model.provider}
						control={
							<span className="kb-backup__actions">
								{levelsOf(model).length > 0 && (
									<Select
										label={`Thinking for ${nameOf(model)}`}
										value={model.thinking ?? BOTS_LEVEL}
										onValueChange={(level) => {
											const { provider, modelId } = model;
											const changed =
												level === BOTS_LEVEL ? { provider, modelId } : { provider, modelId, thinking: level };
											void save(backups.map((backup, i) => (i === index ? changed : backup)));
										}}
										options={[
											{ value: BOTS_LEVEL, label: "Bot's thinking" },
											...levelsOf(model).map((level) => ({
												value: level,
												label: `${THINKING_LABELS[level] ?? level} thinking`,
											})),
										]}
									/>
								)}
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Move ${nameOf(model)} up`}
									disabled={index === 0}
									onClick={() => move(index, -1)}
								>
									<ArrowUp size={14} />
								</button>
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Move ${nameOf(model)} down`}
									disabled={index === backups.length - 1}
									onClick={() => move(index, 1)}
								>
									<ArrowDown size={14} />
								</button>
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Remove ${nameOf(model)}`}
									onClick={() => void save(backups.filter((_, i) => i !== index))}
								>
									<X size={14} />
								</button>
							</span>
						}
					/>
				))}
				{backups.length < MAX && rest.length > 0 && (
					<SettingsRow
						title={backups.length === 0 ? "No backup yet" : "Add another"}
						hint={backups.length === 0 ? "Without one, a failed model stops the bot until you step in." : undefined}
						control={
							rest.length > 0 ? (
								<ModelPicker
									label="Add a backup model"
									placeholder="Add a model"
									models={rest}
									value={null}
									onChange={(picked) => picked && void save([...backups, picked])}
								/>
							) : undefined
						}
					/>
				)}
			</SettingsCard>
		</SettingsSection>
	);
}
