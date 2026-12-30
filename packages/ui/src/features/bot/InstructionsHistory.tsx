import type { Bot } from "@heygofer/protocol";
import { Button } from "../../primitives/Button.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { BOTS, type BotList, useBots, useResource, useStore } from "../../client/store.ts";
import { formatDay } from "../../framework/time.ts";

export function InstructionsHistory({ bot }: { bot: Bot }) {
	const store = useStore();
	const { data: bots } = useBots();
	const key = `instructions:${bot.id}:${bot.instructionsVersion}`;
	const { data, error, reload } = useResource(key, (api) => api.listInstructionVersions({ botId: bot.id }));
	const versions = [...(data?.versions ?? [])].sort((a, b) => b.version - a.version);
	if (data === undefined) return <NotLoaded error={error} onRetry={reload} what="the earlier versions" />;
	if (versions.length === 0) return <p className="kb-settings__hint">No earlier versions yet.</p>;
	const restore = async (version: number) => {
		const next = await store.api.restoreInstructions({ botId: bot.id, version });
		store.typed.set(`instructions:${bot.id}`, undefined);
		store.set<BotList>(BOTS, (list) => list && { ...list, bots: list.bots.map((b) => (b.id === next.id ? next : b)) });
	};
	return (
		<ol className="kb-versions" aria-label="Instruction versions">
			{versions.map((v) => {
				const by = v.author;
				const author =
					by.kind === "user" ? "You" : `Updated by ${bots?.bots.find((b) => b.id === by.botId)?.name ?? "a bot"}`;
				const current = v.version === bot.instructionsVersion;
				return (
					<li key={v.version} className="kb-versions__item">
						<div className="kb-versions__meta">
							<span>Version {v.version}</span>
							<span>
								{author} · {formatDay(v.createdAt)}
							</span>
						</div>
						<p className="kb-versions__text">{v.text || "(empty)"}</p>
						{!current && (
							<Button variant="subtle" size="sm" onClick={() => void restore(v.version)}>
								Restore
							</Button>
						)}
					</li>
				);
			})}
		</ol>
	);
}
