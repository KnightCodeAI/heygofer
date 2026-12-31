import { memo } from "react";
import { type Bot, type Entry, type RoutineRunEntry, previewLine } from "@heygofer/protocol";
import { BotAvatarView } from "../../primitives/avatar/BotAvatarView.tsx";
import { Button } from "../../primitives/Button.tsx";
import { navigate } from "../../framework/routes.ts";
import { BotMessageRow } from "./BotMessageRow.tsx";
import { type CardActions, CardView } from "./cards/CardView.tsx";
import { FileList } from "../../shared/files/FilePreview.tsx";
import { type BotMessageEntry, bubblePlaces, type Place } from "./layout.ts";
import { formatTime } from "../../framework/time.ts";
import { firstLink, LinkPreview } from "./LinkPreview.tsx";
import { type MessageActionHandlers, MessageActions, Reactions } from "./MessageActions.tsx";
import { AnswerCard } from "../../shared/rich/AnswerCard.tsx";
import { Markdown } from "../../shared/rich/Markdown.tsx";
import { emojiOnly, type ReplyPiece, splitReply } from "../../shared/rich/reply-pieces.ts";
import { RoutineRunRow, RunConversationLink } from "../../shared/routines/RoutineRun.tsx";
import { ToolActivity } from "./ToolActivity.tsx";

export type ChatActions = CardActions &
	MessageActionHandlers & {
		retry?: (entryId: string) => void;
		draft?: (text: string) => void;
		setup?: (text?: string) => void;
		openRoutine?: (routineId: string, entryId?: string) => void;
	};

export interface MessageFacts {
	pinned?: (entryId: string) => boolean;
	routineReplies?: (entryId: string) => number;
	runAnswered?: (entryId: string) => RoutineRunEntry | undefined;
}

export interface MessageProps {
	entry: Entry;
	place: Place;
	bots: ReadonlyMap<string, Bot>;
	botId?: string;
	botName?: string;
	actions?: ChatActions;
	replyText?: string;
	updatedBelow?: boolean;
	run?: BotMessageEntry[];
	runs?: RoutineRunEntry[];
	pinned?: boolean;
	answered?: RoutineRunEntry;
	replies?: number;
	zoneOffset: number;
}

function sameProps(before: MessageProps, after: MessageProps): boolean {
	const same = (a: unknown, b: unknown) =>
		Object.is(a, b) ||
		(Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => item === b[index]));
	return (Object.keys({ ...before, ...after }) as (keyof MessageProps)[]).every((key) => same(before[key], after[key]));
}

const BUBBLE_PLACE: Record<Place, string> = {
	single: "",
	first: " kb-bubble--first",
	middle: " kb-bubble--middle",
	last: " kb-bubble--last",
};

function PieceView({ piece, place = "single" }: { piece: ReplyPiece; place?: Place }) {
	if ("card" in piece) return <AnswerCard card={piece.card} />;
	if ("table" in piece) return <Markdown className="kb-prose kb-reply-table" text={piece.table} />;
	return (
		<div className={`kb-bubble${BUBBLE_PLACE[place]}`}>
			<Markdown className="kb-prose" text={piece.text} />
		</div>
	);
}

export const Message = memo(function Message({
	entry,
	place,
	bots,
	botId,
	botName,
	actions,
	replyText,
	updatedBelow,
	run,
	runs,
	pinned,
	answered,
	replies = 0,
}: MessageProps) {
	const time = (
		<time
			className="kb-time"
			data-ref="row-time"
			dateTime={new Date(entry.createdAt).toISOString()}
			aria-label={formatTime(entry.createdAt)}
		>
			{formatTime(entry.createdAt)}
		</time>
	);
	switch (entry.kind) {
		case "message": {
			const speakerName = entry.botId ? bots.get(entry.botId)?.name : undefined;
			const isUser = entry.role === "user" && !entry.from;
			const speaker = isUser ? "your" : entry.from ? "this" : (speakerName ?? botName ?? "bot");
			const pieces: ReplyPiece[] = entry.role === "user" ? [{ text: entry.text }] : splitReply(entry.text);
			const first = pieces[0]!;
			const bare = !("text" in first) && !entry.quote;
			const prose = "text" in first ? first.text : "";
			const below = bare || "text" in first ? pieces.slice(1) : pieces;
			const places = bubblePlaces(place, [!bare, ...below.map((piece) => "text" in piece)]);
			const big =
				!entry.streaming && !entry.quote && !entry.attachments?.length && pieces.length === 1 && emojiOnly(prose);
			const words = pieces.map((piece) => ("text" in piece ? piece.text : "")).join("\n");
			const link = entry.role === "user" || entry.streaming ? undefined : firstLink(words);
			const author = !isUser && entry.botId ? bots.get(entry.botId) : undefined;
			const opens = place === "first" || place === "single";
			const closes = place === "last" || place === "single";
			return (
				<div
					className={`kb-entry kb-entry--message${isUser ? " kb-entry--user" : ""}${opens ? " kb-entry--opens" : ""}${author ? " kb-entry--authored" : ""}`}
					role="article"
					data-ref="row"
					data-entry={entry.id}
				>
					{replyText && (
						<button
							type="button"
							className="kb-reply-quote"
							aria-label="Jump to replied message"
							data-ref="reply-quote"
							onClick={() =>
								document
									.querySelector(`[data-entry="${CSS.escape(entry.replyTo ?? "")}"]`)
									?.scrollIntoView({ block: "center" })
							}
						>
							<span className="kb-reply-quote__label">{previewLine(replyText, 300)}</span>
						</button>
					)}
					{entry.from && opens && (
						<span className="kb-author__name kb-author__name--other" title={entry.from} aria-hidden="true">
							{entry.from}
						</span>
					)}
					{author && opens && actions && (
						<button
							type="button"
							className="kb-author"
							data-color={author.avatar.color}
							onClick={() => navigate({ name: "bot", botId: author.id, pane: "closed" })}
						>
							<span className="kb-author__name">{author.name}</span>
						</button>
					)}
					<div className="kb-bubble-row">
						{author && closes && (
							<span className="kb-author__avatar" aria-hidden="true">
								<BotAvatarView
									shape={author.avatar.shape}
									color={author.avatar.color}
									size={22}
									isInteractive={false}
									isFollowingPointer={false}
								/>
							</span>
						)}
						<div
							className={`kb-bubble${BUBBLE_PLACE[bare ? place : places[0]!]}${bare ? " kb-bubble--bare" : ""}${big ? " kb-bubble--emoji" : ""}`}
							data-ref="message"
							data-bot-color={isUser ? bots.get(botId ?? "")?.avatar.color : undefined}
							data-streaming={entry.streaming ? "" : undefined}
						>
							<span className="kb-visually-hidden">
								{isUser ? "You" : (entry.from ?? speakerName ?? botName ?? "Bot")}
							</span>
							{entry.quote && <blockquote className="kb-bubble__quote">{entry.quote}</blockquote>}
							{entry.from ? (
								<div className="kb-prose kb-prose--plain">{entry.text}</div>
							) : bare ? (
								<PieceView piece={first} />
							) : (
								<Markdown className="kb-prose" text={prose} breaks={isUser} />
							)}
							{actions && <Reactions entry={entry} onReact={(emoji) => actions.react(entry.id, emoji)} />}
							{entry.streaming && (
								<span data-testid="streaming" className="kb-typing" aria-label="Replying">
									<span />
									<span />
									<span />
								</span>
							)}
						</div>
						{!entry.streaming && actions && (
							<MessageActions entry={entry} speaker={speaker} pinned={pinned} handlers={actions} />
						)}
					</div>
					{below.length > 0 && (
						<div className="kb-entry__pieces">
							{below.map((piece, index) => (
								<PieceView key={index} piece={piece} place={places[index + 1]} />
							))}
						</div>
					)}
					{entry.attachments && entry.attachments.length > 0 && (
						<FileList files={entry.attachments} caption={entry.role === "user" ? undefined : entry.text} />
					)}
					{entry.tools && bots.get(entry.botId ?? botId ?? "")?.showTools && <ToolActivity tools={entry.tools} />}
					{link && <LinkPreview url={link} />}
					{answered && actions?.openRoutine && (
						<RunConversationLink run={answered} replies={replies} onOpen={actions.openRoutine} />
					)}
					{time}
				</div>
			);
		}
		case "card":
			return (
				<div className="kb-entry kb-entry--card" data-ref="row" data-entry={entry.id} data-card={entry.card.type}>
					{actions && (
						<CardView
							entry={entry}
							actions={actions}
							botName={(id) => bots.get(id)?.name ?? botName ?? "The bot"}
							updatedBelow={updatedBelow}
						/>
					)}
					{time}
				</div>
			);
		case "bot-message":
			return (
				<div className="kb-entry" data-ref="row" data-entry={entry.id}>
					<BotMessageRow run={run ?? [entry]} bots={bots} />
					{time}
				</div>
			);
		case "routine-run":
			return (
				<div className="kb-entry" data-ref="row" data-entry={entry.id}>
					<RoutineRunRow
						runs={runs ?? [entry]}
						{...(actions?.openRoutine ? { onOpen: actions.openRoutine } : {})}
						replies={replies}
					/>
					{time}
				</div>
			);
		case "turn":
			return (
				<div
					className="kb-entry"
					data-ref="row"
					data-entry={entry.id}
					data-testid={entry.outcome === "pass" ? "turn-passed" : undefined}
				>
					<div className="kb-event">
						<span className="kb-event__label">
							{bots.get(entry.botId)?.name ?? "A bot"}{" "}
							{entry.outcome === "pass" ? "had nothing to add" : "ran out of time"}
						</span>
					</div>
				</div>
			);
		case "event":
			return (
				<div className="kb-entry" data-ref="row" data-entry={entry.id}>
					<div className="kb-event" data-ref="system-event">
						<span className="kb-event__label" data-ref="system-event-label">
							{entry.text}
						</span>
						{entry.retry && actions?.retry && (
							<Button size="sm" variant="secondary" onClick={() => actions?.retry?.(entry.id)}>
								Try again
							</Button>
						)}
					</div>
					{time}
				</div>
			);
	}
}, sameProps);
