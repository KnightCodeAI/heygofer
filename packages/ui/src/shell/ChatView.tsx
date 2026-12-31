import { useMoment } from "../framework/hooks.ts";
import { onlyShown } from "../client/older-messages.ts";
import { deskKey } from "../client/drafts.ts";
import { useBots, useConversation, useUploading } from "../client/store.ts";
import { Thread } from "../features/chat/Thread.tsx";
import { ExchangeHeader, ExchangeSheet } from "../features/chat/Exchange.tsx";
import { PinnedMenu } from "../features/chat/PinnedMenu.tsx";
import { answeringInRoutine, chatOnly, repliesAfter, runOfLastAnswer } from "../features/routines/conversation.ts";
import { RoutineHeader, RoutineSheet, openRoutineConversation } from "./RoutineConversation.tsx";
import { navigate, useViewParam } from "../framework/routes.ts";
import { BotAvatar, threadState, useAvatarReaction } from "../primitives/avatar/BotAvatar.tsx";
import { ChevronRight } from "../primitives/icons/index.ts";
import type { Bot } from "@heygofer/protocol";
import { useMemo, useState } from "react";

export interface ChatViewProps {
	bot: Bot;
	paneOpen: boolean;
}

export function ChatView({ bot, paneOpen }: ChatViewProps) {
	const target = useMemo(() => ({ botId: bot.id }), [bot.id]);
	const view = useConversation(target);
	const [isTyping, onType] = useMoment();
	const isUploading = useUploading(deskKey(target)).length > 0;
	const [reaction, react] = useAvatarReaction();
	const exchange = useViewParam("exchange");
	const routineParam = useViewParam("routine");
	const routine = exchange ? null : routineParam;
	const chatView = useMemo(
		() => view && { ...onlyShown(view, chatOnly), running: view.running && !answeringInRoutine(view) },
		[view],
	);
	const [runActions] = useState(() => ({
		openRoutine: (routineId: string) => openRoutineConversation(routineId),
	}));
	const facts = useMemo(() => {
		const entries = view?.entries ?? [];
		const answers = runOfLastAnswer(entries);
		return {
			routineReplies: (entryId: string) => repliesAfter(entries, entryId),
			runAnswered: (entryId: string) => {
				const runId = answers.get(entryId);
				const run = runId ? entries.find((entry) => entry.id === runId) : undefined;
				return run?.kind === "routine-run" ? run : undefined;
			},
		};
	}, [view]);
	const { data: botList } = useBots();
	const bots = useMemo(() => new Map((botList?.bots ?? []).map((b) => [b.id, b])), [botList]);
	const [quietPill, setQuietPill] = useState<string | undefined>(undefined);
	const quiet = exchange || routine ? bot.id : quietPill === bot.id ? quietPill : undefined;
	if (quiet !== quietPill) setQuietPill(quiet);
	const thread = threadState(view);
	const state =
		thread === "blocked" || thread === "waiting"
			? thread
			: isUploading
				? "uploading"
				: (thread ?? (isTyping ? "listening" : undefined));
	return (
		<>
			<header className="kb-toolbar" data-ref="toolbar">
				{exchange ? (
					<ExchangeHeader bot={bot} entryId={exchange} bots={bots} />
				) : routine ? (
					<RoutineHeader bot={bot} routineId={routine} />
				) : (
					<div role="group" data-ref="chat-header" style={{ display: "flex", justifyContent: "center", minWidth: 0 }}>
						<span role="heading" aria-level={1} aria-label={bot.name} style={{ display: "flex", minWidth: 0 }}>
							<button
								key={bot.id}
								type="button"
								className="kb-identity kb-identity--details"
								data-quiet={quiet === bot.id ? "" : undefined}
								aria-label="View conversation details"
								aria-expanded={paneOpen}
								data-ref="header-identity"
								onClick={() => navigate({ name: "bot", botId: bot.id, pane: paneOpen ? "closed" : "details" })}
							>
								<span className="kb-identity__avatar" data-ref="header-avatar" data-avatar-box="">
									<BotAvatar bot={bot} state={state} reaction={reaction} size={24} />
								</span>
								<span className="kb-identity__name" data-ref="header-name">
									{bot.name}
								</span>
								<span className="kb-identity__chevron" aria-hidden="true">
									<ChevronRight size={14} strokeWidth={2} />
								</span>
							</button>
							<PinnedMenu botId={bot.id} botName={bot.name} />
						</span>
					</div>
				)}
			</header>
			<Thread
				key={bot.id}
				target={target}
				view={chatView}
				name={bot.name}
				botId={bot.id}
				onType={onType}
				onReact={react}
				extraActions={runActions}
				shows={chatOnly}
				facts={facts}
				cover={
					exchange ? (
						<ExchangeSheet botId={bot.id} entryId={exchange} bots={bots} />
					) : routine ? (
						<RoutineSheet bot={bot} routineId={routine} view={view} />
					) : undefined
				}
			/>
		</>
	);
}
