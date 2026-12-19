import type { Bot } from "@heygofer/protocol";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { deskKey } from "../../client/drafts.ts";
import { BOTS, useStore } from "../../client/store.ts";

export function ClearChat({ bot, onClose }: { bot: Bot; onClose: () => void }) {
	const store = useStore();
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	const clear = async () => {
		setBusy(true);
		setProblem(undefined);
		try {
			await store.api.clearConversation({ botId: bot.id });
			store.desks.pending(deskKey({ botId: bot.id }), () => undefined);
			store.reload(BOTS);
			onClose();
		} catch (cause) {
			setProblem(cause instanceof Error ? cause.message : "Could not clear the chat.");
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Clear the chat with ${bot.name}?`}
			width={420}
			dataRef="clear-chat"
			footer={
				<>
					<Button variant="secondary" onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" disabled={busy} onClick={() => void clear()}>
						{busy ? "Clearing…" : "Clear chat"}
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<p className="kb-clear-chat__text">
					{bot.name} starts fresh: the messages leave this chat and it no longer has them in mind. Its memory notes,
					skills, files, routines and settings stay.
				</p>
				{problem && (
					<p className="kb-server-status" data-state="error" role="alert">
						{problem}
					</p>
				)}
			</div>
		</Dialog>
	);
}
