import { type AnswerCard as Card, answerChoices, SEND_DRAFT } from "@heygofer/protocol";
import { createContext, type ReactNode, useContext, useState } from "react";
import { Check } from "../../primitives/icons/index.ts";

export const AnswerSend = createContext<((text: string) => Promise<void>) | undefined>(undefined);

export function AnswerCard({ card }: { card: Card }) {
	const send = useContext(AnswerSend);
	const [chosen, setChosen] = useState<string>();
	const choices = send ? answerChoices(card) : [];
	const choose = (label: string) => {
		if (chosen || !send) return;
		setChosen(label);
		void send(label).catch((error: unknown) => {
			setChosen(undefined);
			throw error;
		});
	};
	const state = (label: string) => (chosen === undefined ? undefined : chosen === label ? "chosen" : "other");
	const choiceButtons = (labels: readonly string[]) => (
		<div className="kb-acard__choices">
			{labels.map((label) => (
				<button
					key={label}
					type="button"
					className="kb-acard__choice"
					data-state={state(label)}
					disabled={chosen !== undefined}
					onClick={() => choose(label)}
				>
					{state(label) === "chosen" && <Check size={14} aria-hidden />}
					{label}
				</button>
			))}
		</div>
	);
	let body: ReactNode;
	if (card.kind === "items")
		body = (
			<ol className="kb-acard__items" data-layout={card.layout ?? "list"} data-ranked={card.ranked || undefined}>
				{card.items.map((item, index) => {
					const inner = (
						<>
							{card.ranked && <span className="kb-acard__rank">{index + 1}</span>}
							<span className="kb-acard__main">
								<span className="kb-acard__name">
									{item.title}
									{item.badge && <span className="kb-acard__badge">{item.badge}</span>}
								</span>
								{item.sub && <span className="kb-acard__sub">{item.sub}</span>}
							</span>
							{item.value && <span className="kb-acard__value">{item.value}</span>}
							{state(item.title) === "chosen" && <Check size={14} className="kb-acard__check" aria-hidden />}
						</>
					);
					return (
						<li key={index}>
							{choices.length ? (
								<button
									type="button"
									className="kb-acard__item"
									data-state={state(item.title)}
									disabled={chosen !== undefined}
									onClick={() => choose(item.title)}
								>
									{inner}
								</button>
							) : item.url ? (
								<a className="kb-acard__item" href={item.url} target="_blank" rel="noreferrer noopener">
									{inner}
								</a>
							) : (
								<div className="kb-acard__item">{inner}</div>
							)}
						</li>
					);
				})}
			</ol>
		);
	else if (card.kind === "compare")
		body = (
			<div className="kb-acard__scroll">
				<table className="kb-acard__table">
					<thead>
						<tr>
							<th scope="col" />
							{card.columns.map((column, index) => (
								<th key={index} scope="col" data-winner={card.winner === index || undefined}>
									{card.winner === index && <span className="kb-acard__badge">Pick</span>}
									<span className="kb-acard__name">{column.label}</span>
									{column.sub && <span className="kb-acard__sub">{column.sub}</span>}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{card.rows.map((row, r) => (
							<tr key={r}>
								<th scope="row">{row.label}</th>
								{row.values.map((value, index) => (
									<td key={index} data-best={row.best === index || undefined}>
										{value}
									</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</div>
		);
	else if (card.kind === "facts")
		body = (
			<dl className="kb-acard__facts">
				{card.facts.map((fact, index) => (
					<div key={index} className="kb-acard__fact">
						<dt>{fact.label}</dt>
						<dd>{fact.value}</dd>
					</div>
				))}
			</dl>
		);
	else if (card.kind === "schedule")
		body = (
			<ol className="kb-acard__events">
				{card.events.map((event, index) => {
					const label = `${event.time} ${event.title}`;
					const inner = (
						<>
							<span className="kb-acard__time">
								{event.time}
								{event.end && <span className="kb-acard__sub">{event.end}</span>}
							</span>
							<span className="kb-acard__main">
								<span className="kb-acard__name">{event.title}</span>
								{(event.where || event.note) && (
									<span className="kb-acard__sub">{[event.where, event.note].filter(Boolean).join(" · ")}</span>
								)}
							</span>
							{state(label) === "chosen" && <Check size={14} className="kb-acard__check" aria-hidden />}
						</>
					);
					return (
						<li key={index}>
							{choices.length ? (
								<button
									type="button"
									className="kb-acard__item"
									data-state={state(label)}
									disabled={chosen !== undefined}
									onClick={() => choose(label)}
								>
									{inner}
								</button>
							) : (
								<div className="kb-acard__item">{inner}</div>
							)}
						</li>
					);
				})}
			</ol>
		);
	else
		body = (
			<div className="kb-acard__draft">
				{(card.to || card.subject) && (
					<dl className="kb-acard__facts">
						{card.to && (
							<div className="kb-acard__fact">
								<dt>To</dt>
								<dd>{card.to}</dd>
							</div>
						)}
						{card.subject && (
							<div className="kb-acard__fact">
								<dt>Subject</dt>
								<dd>{card.subject}</dd>
							</div>
						)}
					</dl>
				)}
				<p className="kb-acard__body">{card.body}</p>
			</div>
		);
	return (
		<section className="kb-acard" data-kind={card.kind} data-ref="answer-card" aria-label={card.title}>
			<header className="kb-acard__head">
				<h4 className="kb-acard__title">{card.title}</h4>
				{card.kind === "compare" && card.verdict && <p className="kb-acard__verdict">{card.verdict}</p>}
			</header>
			{body}
			{(card.kind === "items" || card.kind === "facts") && card.note && <p className="kb-acard__note">{card.note}</p>}
			{card.kind !== "facts" && card.kind !== "draft" && card.pick && (
				<footer className="kb-acard__pick">
					<p className="kb-acard__question">{card.pick.question}</p>
					{card.kind === "compare" && choices.length > 0 && choiceButtons(choices)}
				</footer>
			)}
			{card.kind === "draft" && choices.length > 0 && (
				<footer className="kb-acard__pick">{choiceButtons([SEND_DRAFT])}</footer>
			)}
			{(card.sources?.length || card.asOf) && (
				<p className="kb-acard__sources">
					{card.sources?.map((source, index) => (
						<a key={index} href={source.url} target="_blank" rel="noreferrer noopener">
							{source.title}
						</a>
					))}
					{card.asOf && <span>As of {card.asOf}</span>}
				</p>
			)}
		</section>
	);
}
