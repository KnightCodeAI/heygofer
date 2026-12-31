import { bubbles, type Entry } from "@heygofer/protocol";
import {
	Copy,
	MoreHorizontal,
	Pin,
	PinOff,
	Quote,
	Reply,
	SmilePlus,
	Square,
	Volume2,
} from "../../primitives/icons/index.ts";
import { useState } from "react";
import { Menu, MenuItem } from "../../primitives/Menu.tsx";
import { Tooltip } from "../../primitives/Tooltip.tsx";
import { useCopy } from "../../primitives/use-copy.ts";
import { ReactionPicker } from "./ReactionPicker.tsx";
import { stopSpeaking, useSpeaking } from "./voice/speaker.ts";

type MessageEntry = Extract<Entry, { kind: "message" }>;

export interface MessageActionHandlers {
	react: (entryId: string, emoji: string) => void;
	reply: (entry: MessageEntry) => void;
	quote: (text: string, entryId: string) => void;
	pin?: (entry: MessageEntry, pinned: boolean) => void;
	pinned?: (entryId: string) => boolean;
	readAloud?: (entry: MessageEntry) => void;
}

export function MessageActions({
	entry,
	speaker,
	handlers,
}: {
	entry: MessageEntry;
	speaker: string;
	handlers: MessageActionHandlers;
}) {
	const selectionIn = () => {
		const selection = window.getSelection();
		const text = selection?.toString().trim();
		const node = selection?.anchorNode;
		const bubble = node
			? (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement)?.closest(
					`[data-entry="${entry.id}"]`,
				)
			: null;
		return text && bubble ? text : undefined;
	};
	const [selected, setSelected] = useState<string>();
	const copyText = useCopy();
	const reading = useSpeaking()?.id === entry.id;
	return (
		<div
			className="kb-hover-actions"
			role="toolbar"
			aria-label={`Message actions for ${speaker} message`}
			data-ref="message-actions"
		>
			{entry.role !== "user" && (
				<ReactionPicker
					onPick={(emoji) => handlers.react(entry.id, emoji)}
					trigger={
						<button type="button" className="kb-hover-actions__button" aria-label="Add reaction">
							<SmilePlus size={14} strokeWidth={1.75} />
						</button>
					}
				/>
			)}
			<button
				type="button"
				className="kb-hover-actions__button"
				aria-label={`Reply to ${speaker} message`}
				onClick={() => handlers.reply(entry)}
			>
				<Reply size={14} strokeWidth={1.75} />
			</button>
			<Menu
				label="More message actions"
				align="end"
				onOpenChange={(open) => open && setSelected(selectionIn())}
				trigger={
					<button type="button" className="kb-hover-actions__button" aria-label="More message actions">
						<MoreHorizontal size={14} strokeWidth={1.75} />
					</button>
				}
			>
				<MenuItem icon={<Copy size={14} />} onSelect={() => void copyText(bubbles(entry.text).join("\n\n"))}>
					Copy
				</MenuItem>
				{entry.requestId && (
					<MenuItem icon={<Copy size={14} />} onSelect={() => void copyText(entry.requestId ?? "", entry.requestId)}>
						Copy request ID
					</MenuItem>
				)}
				<MenuItem icon={<Quote size={14} />} onSelect={() => handlers.quote(selected ?? entry.text, entry.id)}>
					Quote
				</MenuItem>
				{handlers.readAloud &&
					entry.role !== "user" &&
					(reading ? (
						<MenuItem icon={<Square size={12} />} onSelect={stopSpeaking}>
							Stop reading
						</MenuItem>
					) : (
						<MenuItem icon={<Volume2 size={14} />} onSelect={() => handlers.readAloud?.(entry)}>
							Read aloud
						</MenuItem>
					))}
				{handlers.pin &&
					(handlers.pinned?.(entry.id) ? (
						<MenuItem icon={<PinOff size={14} />} onSelect={() => handlers.pin?.(entry, false)}>
							Unpin
						</MenuItem>
					) : (
						<MenuItem icon={<Pin size={14} />} onSelect={() => handlers.pin?.(entry, true)}>
							Pin
						</MenuItem>
					))}
			</Menu>
		</div>
	);
}

export function Reactions({ entry, onReact }: { entry: MessageEntry; onReact: (emoji: string) => void }) {
	if (!entry.reactions?.length) return null;
	return (
		<div className="kb-reactions">
			{entry.reactions.map((reaction) => (
				<Tooltip
					key={reaction.emoji}
					side="top"
					content={reaction.mine ? `You reacted with ${reaction.emoji}` : `Reacted with ${reaction.emoji}`}
				>
					<button
						type="button"
						className="kb-reaction"
						aria-pressed={reaction.mine}
						aria-label={`${reaction.mine ? "You reacted with" : "Reacted with"} ${reaction.emoji}. Toggle your ${reaction.emoji} reaction`}
						data-count={reaction.count}
						onClick={() => onReact(reaction.emoji)}
					>
						<span aria-hidden>{reaction.emoji}</span>
						<span className="kb-reaction__count">{reaction.count}</span>
					</button>
				</Tooltip>
			))}
		</div>
	);
}
