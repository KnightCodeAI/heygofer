import type { Bot } from "@heygofer/protocol";
import { BotAvatar } from "../primitives/avatar/BotAvatar.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { deskKey } from "../client/drafts.ts";
import { useStore } from "../client/store.ts";
import { navigate } from "../framework/routes.ts";
import { clearShare } from "../framework/share.ts";

export function SharePicker({ text, bots, onClose }: { text: string; bots: Bot[]; onClose: () => void }) {
	const { desks } = useStore();
	const close = () => {
		clearShare();
		onClose();
	};
	return (
		<Dialog open onOpenChange={(open) => !open && close()} title="Send to a bot" width={420} dataRef="share-picker">
			<div className="kb-dialog__body kb-settings">
				<p className="kb-share__text">{text}</p>
				{bots.length === 0 ? (
					<p className="kb-settings__hint">Create a bot first, then share again.</p>
				) : (
					<ul className="kb-share__list">
						{bots.map((bot) => (
							<li key={bot.id}>
								<button
									type="button"
									className="kb-share__bot"
									onClick={() => {
										navigate({ name: "bot", botId: bot.id, pane: "closed" });
										desks.draft(deskKey({ botId: bot.id }), (now) => ({
											text: now.text ? `${now.text}\n${text}` : text,
										}));
										close();
									}}
								>
									<span className="kb-share__avatar" aria-hidden>
										<BotAvatar bot={bot} size={28} />
									</span>
									<span className="kb-share__name">{bot.name}</span>
									{bot.purpose && <span className="kb-share__purpose">{bot.purpose}</span>}
								</button>
							</li>
						))}
					</ul>
				)}
			</div>
		</Dialog>
	);
}
