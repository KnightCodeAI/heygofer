import type { Bot } from "@heygofer/protocol";
import { BotAvatar } from "../../primitives/avatar/BotAvatar.tsx";
import { useBots, useResource, useStore } from "../../client/store.ts";
import { Checkbox } from "../../primitives/Checkbox.tsx";

export function ManagedBots({ bot }: { bot: Bot }) {
	const store = useStore();
	const key = `managed:${bot.id}`;
	const { data } = useResource(key, (api) => api.listManagedBots({ botId: bot.id }));
	const { data: all } = useBots();
	const managed = new Set((data?.bots ?? []).map((b) => b.id));
	const others = (all?.bots ?? []).filter((b) => b.id !== bot.id && !b.archived);
	const set = (id: string, on: boolean) => {
		const next = (all?.bots ?? []).filter((b) => (b.id === id ? on : managed.has(b.id)));
		const hidden = (data?.bots ?? []).filter((b) => b.id !== id && !next.some((shown) => shown.id === b.id));
		const bots = [...hidden, ...next];
		void store.save<{ bots: Bot[] }>(
			key,
			() => ({ bots }),
			() => store.api.setManagedBots({ botId: bot.id, botIds: bots.map((b) => b.id) }),
		);
	};
	return (
		<div className="kb-settings__field" role="group" aria-label="Manages">
			<p className="kb-settings__hint">
				Changes it makes to these bots' instructions or models always wait for your approval, showing the full change.
			</p>
			{others.map((other) => (
				<label key={other.id} className="kb-recipe__check kb-member">
					<Checkbox checked={managed.has(other.id)} onCheckedChange={(checked) => set(other.id, checked)} />
					<span className="kb-member__avatar" data-avatar-box="">
						<BotAvatar bot={other} size={20} pointerArea=".kb-member" />
					</span>
					<span>{other.name}</span>
				</label>
			))}
		</div>
	);
}
