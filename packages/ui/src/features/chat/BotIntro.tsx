import type { Bot, CatalogEntry, Routine } from "@heygofer/protocol";
import { type CSSProperties, type KeyboardEvent } from "react";
import { BotAvatar } from "../../primitives/avatar/BotAvatar.tsx";
import { AppTile } from "../../primitives/browser.tsx";
import { ArrowUp, CalendarClock, Monitor, Plus, X } from "../../primitives/icons/index.ts";
import { triggerWords } from "../../framework/schedule-words.ts";
import { navigate } from "../../framework/routes.ts";
import { deskKey } from "../../client/drafts.ts";
import { useResource, useSetupStep, useStore, useUploading } from "../../client/store.ts";
import { useDerivedState, usePromise } from "../../framework/hooks.ts";
import { delay } from "../../framework/time.ts";

export function firstTasks(bot: Pick<Bot, "starters" | "computerAccess">): string[] {
	if (bot.starters?.length) return bot.starters;
	return [
		"What can you help me with?",
		bot.computerAccess ? "Open this page and give me the main points:" : "Help me write a short email to:",
		"Every Friday at 4pm, remind me to review my week",
	];
}

export function introKit(
	bot: Pick<Bot, "appIds">,
	catalog: readonly Pick<CatalogEntry, "id" | "name" | "icon" | "connection">[],
	routines: readonly Pick<Routine, "id" | "name" | "active" | "triggers">[],
) {
	const apps = bot.appIds.flatMap((id) => catalog.filter((entry) => entry.id === id));
	return {
		connected: apps.filter((entry) => entry.connection?.status === "connected"),
		toConnect: apps.filter((entry) => entry.connection?.status !== "connected"),
		routines: routines.filter((routine) => routine.active && routine.triggers.some((t) => t.kind === "schedule")),
	};
}

export const blankBot = (bot: Pick<Bot, "purpose" | "instructions" | "starters" | "archived">) =>
	!bot.archived && !bot.purpose.trim() && !bot.instructions.trim() && !bot.starters?.length;

export const SETUP_CHOICES = [
	"Research and digging into topics",
	"Keeping an eye on things for me",
	"Email, calendar and messages",
	"Bookings, shopping and errands",
	"Data, spreadsheets and reports",
];
const LETTERS = "ABCDEFGH";
const closedKey = (botId: string) => `kb-setup-closed:${botId}`;
const wasClosed = (botId: string) => {
	try {
		return localStorage.getItem(closedKey(botId)) === "1";
	} catch {
		return false;
	}
};

export function greetingLine(bot: Pick<Bot, "id" | "name" | "purpose" | "instructions" | "starters" | "archived">) {
	const purpose = bot.purpose.trim();
	if (purpose) return purpose;
	const ask =
		blankBot(bot) && !wasClosed(bot.id)
			? "What would you like me to do?"
			: "Ask me a question, or hand me a task to work on.";
	return `Hi, I'm ${bot.name}. ${ask}`;
}

const SHOWN_ROUTINES = 2;
const TYPING_MS = 650;

export function BotIntro({
	bot,
	onPick,
	onSetup,
}: {
	bot: Bot;
	onPick?: (text: string) => void;
	onSetup?: (text?: string) => void;
}) {
	const { data: catalog } = useResource("catalog", (api) => api.listCatalog({}));
	const { data: routineList } = useResource(`routines:${bot.id}`, (api) => api.listRoutines({ botId: bot.id }));
	const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
	const [typed, setTyped] = useDerivedState(still, [bot.id, still]);
	usePromise((signal) => delay(TYPING_MS, signal).then(() => setTyped(true)), still ? null : [bot.id]);

	const [closed, setClosed] = useDerivedState(wasClosed(bot.id), [bot.id]);
	const { desks } = useStore();
	const askedOther = useSetupStep(deskKey({ botId: bot.id }));
	const sending = useUploading(deskKey({ botId: bot.id })).length > 0;
	const offer = onSetup !== undefined && blankBot(bot) && !closed;
	const kit = introKit(bot, catalog?.entries ?? [], routineList?.routines ?? []);
	const tasks = onPick && !bot.archived && !offer ? firstTasks(bot) : [];
	const purpose = bot.purpose.trim();
	const hasKit = kit.connected.length + kit.toConnect.length + kit.routines.length > 0 || bot.computerAccess;
	const color = { "--kb-intro-you": `var(--kb-bubble-user-${bot.avatar.color}, var(--kb-bubble-user-default))` };
	return (
		<div className="kb-intro" data-ref="transcript-empty" style={color as CSSProperties}>
			<div className="kb-intro__bot">
				<span className="kb-intro__avatar">
					<BotAvatar bot={bot} size={32} />
				</span>
				{!typed ? (
					<div className="kb-bubble kb-intro__bubble" aria-hidden>
						<span className="kb-typing">
							<span />
							<span />
							<span />
						</span>
					</div>
				) : (
					<div className="kb-bubble kb-intro__bubble" data-shown="">
						<p className="kb-intro__hello">
							Hi, I'm <strong>{bot.name}</strong>.
						</p>
						{offer ? (
							<p className="kb-intro__purpose">What would you like me to do?</p>
						) : (
							<p className="kb-intro__purpose">{purpose || "Ask me a question, or hand me a task to work on."}</p>
						)}
						{hasKit && (
							<div className="kb-intro__kit">
								{(kit.connected.length > 0 || kit.toConnect.length > 0 || bot.computerAccess) && (
									<div className="kb-intro__tools" role="list" aria-label="What it works with">
										{kit.connected.map((entry) => (
											<span key={entry.id} className="kb-intro__tool" role="listitem">
												<AppTile entry={entry} size={16} />
												{entry.name}
											</span>
										))}
										{bot.computerAccess && (
											<span className="kb-intro__tool" role="listitem">
												<Monitor size={14} aria-hidden />
												{bot.privateComputer ? "Its own computer" : "A computer"}
											</span>
										)}
										{kit.toConnect.map((entry) => (
											<button
												key={entry.id}
												type="button"
												className="kb-intro__tool kb-intro__connect"
												role="listitem"
												title={`${bot.name} is set up to use ${entry.name}`}
												onClick={() => navigate({ name: "connectors", appId: entry.id })}
											>
												<Plus size={12} aria-hidden />
												Connect {entry.name}
											</button>
										))}
									</div>
								)}
								{kit.routines.length > 0 && (
									<ul className="kb-intro__routines" aria-label="Its routines">
										{kit.routines.slice(0, SHOWN_ROUTINES).map((routine) => (
											<li key={routine.id}>
												<CalendarClock size={13} aria-hidden />
												<span>
													<strong>{routine.name}</strong> ·{" "}
													{triggerWords(routine.triggers.find((t) => t.kind === "schedule")!)}
												</span>
											</li>
										))}
										{kit.routines.length > SHOWN_ROUTINES && (
											<li className="kb-intro__more">
												and {kit.routines.length - SHOWN_ROUTINES} more on the calendar
											</li>
										)}
									</ul>
								)}
							</div>
						)}
					</div>
				)}
			</div>
			{typed && offer && (
				<SetupCard
					asked={askedOther}
					locked={askedOther || sending}
					onPick={(text) => {
						onSetup(text);
					}}
					onClose={() => {
						try {
							localStorage.setItem(closedKey(bot.id), "1");
						} catch {}
						desks.draft(deskKey({ botId: bot.id }), () => ({ setup: false }));
						setClosed(true);
					}}
				/>
			)}
			{typed && offer && askedOther && (
				<div className="kb-intro__bot kb-intro__bot--more">
					<div className="kb-bubble kb-intro__bubble" data-shown="">
						<p className="kb-intro__purpose">
							Great. Tell me what you'd like help with, in your own words, and I'll set myself up for it. For example:
							“sort my inbox every morning” or “research our competitors every week”.
						</p>
					</div>
				</div>
			)}
			{typed && tasks.length > 0 && (
				<div className="kb-intro__you">
					<span className="kb-intro__label">Start with</span>
					<ul className="kb-intro__moves" aria-label="Things to ask">
						{tasks.map((task, index) => (
							<li key={task} style={{ animationDelay: `${120 + index * 70}ms` }}>
								<button type="button" className="kb-intro__move" onClick={() => onPick?.(task)}>
									<span>{task}</span>
									<ArrowUp size={14} className="kb-intro__send" aria-hidden />
								</button>
							</li>
						))}
					</ul>
					<span className="kb-intro__hint">or press Tab in the message box</span>
				</div>
			)}
		</div>
	);
}

function SetupCard({
	asked,
	locked,
	onPick,
	onClose,
}: {
	asked: boolean;
	locked: boolean;
	onPick: (text?: string) => void;
	onClose: () => void;
}) {
	const options: { label: string; text?: string }[] = [
		...SETUP_CHOICES.map((choice) => ({ label: choice, text: choice })),
		{ label: "Something else" },
	];
	const byLetter = (event: KeyboardEvent<HTMLElement>) => {
		const index = LETTERS.indexOf(event.key.toUpperCase());
		if (locked || event.key.length !== 1 || index < 0 || index >= options.length) return;
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		event.preventDefault();
		onPick(options[index]!.text);
	};
	return (
		<div
			className="kb-msg-card kb-setup-card"
			role="group"
			aria-label="What should I help you with first?"
			data-ref="setup-card"
		>
			<section className="kb-msg-card__surface" onKeyDown={byLetter}>
				<div className="kb-setup-card__head">
					<p className="kb-msg-card__question">What should I help you with first?</p>
					<button type="button" className="kb-setup-card__close" aria-label="Close question" onClick={onClose}>
						<X size={14} aria-hidden />
					</button>
				</div>
				<div className="kb-answers" role="group" aria-label="Your answer">
					{options.map((option, index) => (
						<button
							key={option.label}
							type="button"
							className="kb-answer"
							disabled={locked}
							aria-pressed={asked && option.text === undefined}
							onClick={() => onPick(option.text)}
						>
							<span className="kb-keycap">{LETTERS[index]}</span>
							<span className="kb-answer__text">
								<span className="kb-answer__label">{option.label}</span>
							</span>
						</button>
					))}
				</div>
			</section>
		</div>
	);
}
