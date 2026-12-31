import { useEscapeLayer } from "../../framework/escape.ts";
import type { Bot, Entry } from "@heygofer/protocol";
import { ArrowLeftRight } from "../../primitives/icons/index.ts";
import { useMemo, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { setViewParam } from "../../framework/routes.ts";
import { useResource } from "../../client/store.ts";
import { PeerAvatar } from "./BotMessageRow.tsx";
import { layoutEntries } from "./layout.ts";
import { formatStamp, timeZoneName } from "../../framework/time.ts";
import { Message } from "./Message.tsx";

function useExchange(botId: string, entryId: string) {
	return useResource(`exchange:${botId}:${entryId}`, (api) => api.getExchange({ botId, entryId })).data;
}

export function ExchangeHeader({ bot, entryId, bots }: { bot: Bot; entryId: string; bots: ReadonlyMap<string, Bot> }) {
	const exchange = useExchange(bot.id, entryId);
	const peer = exchange ? bots.get(exchange.peerBotId) : undefined;
	const peerName = peer?.name ?? "Bot";
	return (
		<div role="group" data-ref="chat-header" style={{ display: "flex", justifyContent: "center", minWidth: 0 }}>
			<div
				role="heading"
				aria-level={2}
				aria-label={`Bot exchange between ${bot.name} and ${peerName}`}
				className="kb-identity kb-exchange-head"
				data-ref="exchange-header"
			>
				<span className="kb-exchange-head__participant">
					<PeerAvatar bot={bot} size={24} />
					<span className="kb-identity__name">{bot.name}</span>
				</span>
				{exchange && (
					<span className="kb-exchange-head__tail">
						<span className="kb-exchange-head__tail-inner">
							<span className="kb-exchange-head__arrow" aria-hidden="true">
								<ArrowLeftRight size={16} strokeWidth={2} />
							</span>
							<span className="kb-exchange-head__participant">
								<PeerAvatar bot={peer} size={24} />
								<span className="kb-identity__name" title={peerName}>
									{peerName}
								</span>
							</span>
						</span>
					</span>
				)}
			</div>
		</div>
	);
}

export function ExchangeSheet({
	botId,
	entryId,
	bots,
}: {
	botId: string;
	entryId: string;
	bots: ReadonlyMap<string, Bot>;
}) {
	const exchange = useExchange(botId, entryId);
	const [closing, setClosing] = useState(false);
	const timeZone = timeZoneName();
	const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
	const close = () => (reducedMotion ? setViewParam("exchange", null) : setClosing(true));
	useEscapeLayer(close);
	const rows = useMemo(
		() =>
			layoutEntries(
				(exchange?.messages ?? []).map((message, index): Entry => ({
					kind: "message",
					id: `exchange-${index}`,
					role: "assistant",
					botId: message.from,
					text: message.text,
					createdAt: message.createdAt,
				})),
			),
		[exchange],
	);
	return (
		<section
			className="kb-exchange-sheet"
			aria-label="Bot exchange"
			data-closing={closing ? "" : undefined}
			data-ref="exchange-sheet"
			onAnimationEnd={(event) => closing && event.target === event.currentTarget && setViewParam("exchange", null)}
		>
			<div className="kb-transcript kb-exchange-sheet__messages" role="log" aria-label="Bot exchange transcript">
				<div className="kb-transcript__inner">
					{exchange && rows.length === 0 && <p className="kb-exchange-sheet__empty">No messages from this agent yet</p>}
					{rows.map((row) =>
						row.kind === "day" ? (
							<div key={row.key} className="kb-entry">
								<div className="kb-day">
									<time dateTime={new Date(row.at).toISOString()}>{formatStamp(row.at)}</time>
								</div>
							</div>
						) : (
							<Message
								key={row.key}
								entry={row.entry}
								place={row.place}
								bots={bots}
								botId={botId}
								timeZone={timeZone}
							/>
						),
					)}
				</div>
			</div>
			<div className="kb-exchange-sheet__fade" aria-hidden="true" />
			<div className="kb-exchange-sheet__footer">
				<Button className="kb-exchange-sheet__close" onClick={close}>
					Close Chat
				</Button>
			</div>
		</section>
	);
}
