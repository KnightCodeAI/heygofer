import type { Bot } from "@heygofer/protocol";
import { BotAvatar } from "../../primitives/avatar/BotAvatar.tsx";
import { useBots, useResource, useStore } from "../../client/store.ts";
import { Checkbox } from "../../primitives/Checkbox.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";

export function ManagedBots({ bot }: { bot: Bot }) {
	const store = useStore();
	const key = `managed:${bot.id}`;
	const { data, error, reload } = useResource(key, (api) => api.listManagedBots({ botId: bot.id }));
	const { data: all } = useBots();
	const managed = new Set((data?.bots ?? []).map((b) => b.id));
	const others = (all?.bots ?? []).filter((b) => b.id !== bot.id && !b.archived);
	const set = (one: Bot, on: boolean) =>
		void store.save<{ bots: Bot[] }>(
			key,
			({ bots }) => ({ bots: [...bots.filter((b) => b.id !== one.id), ...(on ? [one] : [])] }),
			({ bots }) => store.api.setManagedBots({ botId: bot.id, botIds: bots.map((b) => b.id) }),
		);
	return (
		<div className="kb-settings__field" role="group" aria-label="Manages">
			<p className="kb-settings__hint">
				Changes it makes to these bots' instructions or models always wait for your approval, showing the full change.
			</p>
			{!data && <NotLoaded error={error} onRetry={reload} what="the bots it manages" />}
			{(data ? others : []).map((other) => (
				<label key={other.id} className="kb-recipe__check kb-member">
					<Checkbox
						checked={managed.has(other.id)}
						disabled={!data}
						onCheckedChange={(checked) => set(other, checked)}
					/>
					<span className="kb-member__avatar" data-avatar-box="">
						<BotAvatar bot={other} size={20} pointerArea=".kb-member" />
					</span>
					<span>{other.name}</span>
				</label>
			))}
		</div>
	);
}
