import type { Group } from "@heygofer/protocol";
import { ChevronRight } from "../primitives/icons/index.ts";
import { useMemo } from "react";
import { Thread } from "../features/chat/Thread.tsx";
import { navigate } from "../framework/routes.ts";
import { useChatBots, useConversation } from "../client/store.ts";
import { GroupAvatar } from "../features/groups/GroupAvatar.tsx";
import { GroupWorking } from "../features/groups/TurnIndicator.tsx";

export function GroupChat({ group, paneOpen }: { group: Group; paneOpen: boolean }) {
	const target = useMemo(() => ({ groupId: group.id }), [group.id]);
	const view = useConversation(target);
	const bots = useChatBots();
	const members = group.memberIds.map((id) => bots.get(id)).filter((b) => b !== undefined);
	return (
		<>
			<header className="kb-toolbar" data-ref="toolbar">
				<div role="group" data-ref="chat-header" style={{ display: "flex", justifyContent: "center", minWidth: 0 }}>
					<span role="heading" aria-level={1} aria-label={group.name} style={{ display: "flex", minWidth: 0 }}>
						<button
							type="button"
							className="kb-identity kb-identity--details kb-identity--group"
							aria-label="View group details"
							aria-expanded={paneOpen}
							title={members.map((b) => b.name).join(", ")}
							onClick={() => navigate({ name: "group", groupId: group.id, pane: paneOpen ? "closed" : "details" })}
						>
							<span className="kb-identity__group" data-avatar-box="">
								<GroupAvatar members={members} size={24} />
							</span>
							<span className="kb-identity__name">{group.name}</span>
							<span className="kb-identity__chevron" aria-hidden="true">
								<ChevronRight size={14} strokeWidth={2} />
							</span>
						</button>
					</span>
				</div>
			</header>
			<Thread
				key={group.id}
				target={target}
				view={view}
				name={group.name}
				tail={<GroupWorking view={view} bots={bots} lead={bots.get(group.leadId)} />}
			/>
		</>
	);
}
