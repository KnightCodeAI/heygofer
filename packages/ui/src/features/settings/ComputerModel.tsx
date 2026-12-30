import type { ModelRef } from "@heygofer/protocol";
import { X } from "../../primitives/icons/index.ts";
import { ModelPicker, modelKey, THINKING_LABELS, useModels } from "../../shared/models/ModelPicker.tsx";
import { Select } from "../../primitives/Select.tsx";
import { useResource, useStore } from "../../client/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";

const KEY = "computer-model";
const BOTS_LEVEL = "bot";

export function ComputerModel() {
	const store = useStore();
	const models = useModels();
	const { data, error, reload } = useResource(KEY, (api) => api.getComputerModel({}));
	const seeing = models.filter((model) => model.images);
	if (seeing.length === 0) return null;
	const current = data?.model;
	const save = async (model: ModelRef | undefined) => {
		store.set(KEY, () => (model ? { model } : {}));
		await store.api.setComputerModel(model ? { model } : {});
		store.reload(KEY);
	};
	const option = current ? models.find((model) => modelKey(model) === modelKey(current)) : undefined;
	const levels = option?.thinking ?? [];
	return (
		<SettingsSection
			title="Model for using the computer"
			hint="While a bot works its computer's screen, it runs on this model, then goes back to its own. Pick one that reads screenshots well."
		>
			{!data && <NotLoaded error={error} onRetry={reload} what="the model for using the computer" />}
			{data && (
				<SettingsCard>
					<SettingsRow
						title={current ? (option?.name ?? current.modelId) : "Each bot's own model"}
						hint={current ? current.provider : "Bots on a model that cannot read images cannot see the screen."}
						control={
							<span className="kb-backup__actions">
								{current && levels.length > 0 && (
									<Select
										label="Thinking for using the computer"
										value={current.thinking ?? BOTS_LEVEL}
										onValueChange={(level) => {
											const { provider, modelId } = current;
											void save(level === BOTS_LEVEL ? { provider, modelId } : { provider, modelId, thinking: level });
										}}
										options={[
											{ value: BOTS_LEVEL, label: "Bot's thinking" },
											...levels.map((level) => ({
												value: level,
												label: `${THINKING_LABELS[level] ?? level} thinking`,
											})),
										]}
									/>
								)}
								<ModelPicker
									label="Model for using the computer"
									placeholder={current ? "Change" : "Choose a model"}
									models={seeing}
									value={null}
									onChange={(picked) => picked && void save({ provider: picked.provider, modelId: picked.modelId })}
								/>
								{current && (
									<button
										type="button"
										className="kb-hover-actions__button"
										aria-label="Use each bot's own model"
										onClick={() => void save(undefined)}
									>
										<X size={14} />
									</button>
								)}
							</span>
						}
					/>
				</SettingsCard>
			)}
		</SettingsSection>
	);
}
