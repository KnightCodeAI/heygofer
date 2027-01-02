import type { Bot, InboxItem } from "@heygofer/protocol";
import { Check, Circle, MoreHorizontal, Pin, PinOff } from "../../primitives/icons/index.ts";
import { BotAvatar } from "../../primitives/avatar/BotAvatar.tsx";
import { formatStamp } from "../../framework/time.ts";
import { Chips } from "../../primitives/browser.tsx";
import { Button } from "../../primitives/Button.tsx";
import { Menu, MenuItem } from "../../primitives/Menu.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { navigate, type Route, setViewParam, useViewParam } from "../../framework/routes.ts";
import { INBOX, useBots, useResource, useStore } from "../../client/store.ts";
import { TaskList } from "./TaskList.tsx";

export const KIND_LABELS: Record<InboxItem["kind"], string> = {
	approval: "Approval",
	question: "Question",
	takeover: "Take control",
	review: "To review",
	failure: "Failed",
	task: "Task",
	nudge: "Prepared for you",
};

export function leadsTo(item: InboxItem): { to: Route | string; label?: string } {
	const [, kind, id = ""] = /^(note|app|app-events):(.*)$/s.exec(item.entryId ?? "") ?? [];
	if (kind === "note") return { to: { name: "bot", botId: item.botId, pane: "memory" }, label: "Review memory" };
	if (kind === "app") return { to: { name: "connectors", appId: id.split(":")[0]! }, label: "Reconnect" };
	if (kind === "app-events") return { to: { name: "routines" }, label: "See routines" };
	if (item.botId === "account") return { to: { name: "connectors" }, label: "Connect apps" };
	return {
		to: item.entryId
			? `/bots/${encodeURIComponent(item.botId)}?entry=${encodeURIComponent(item.entryId)}`
			: { name: "bot", botId: item.botId, pane: "closed" },
	};
}

type Filter = "open" | "unread" | "done";

export function groupInbox(
	items: InboxItem[],
	bots: Bot[],
	filter: Filter,
): { key: string; title: string; bot?: Bot; items: InboxItem[] }[] {
	const shown = items.filter((i) => (filter === "done" ? i.done : !i.done && (filter === "open" || !i.read)));
	const newest = (a: InboxItem, b: InboxItem) => b.createdAt - a.createdAt;
	const pinned = shown.filter((i) => i.pinned).sort(newest);
	const groups = bots
		.map((bot) => ({
			key: bot.id,
			title: bot.name,
			bot,
			items: shown.filter((i) => !i.pinned && i.botId === bot.id).sort(newest),
		}))
		.filter((g) => g.items.length > 0);
	const account = shown.filter((i) => !i.pinned && i.botId === "account").sort(newest);
	return [
		...(pinned.length ? [{ key: "pinned", title: "Pinned", items: pinned }] : []),
		...(account.length ? [{ key: "account", title: "Your account", items: account }] : []),
		...groups,
	];
}

export function Inbox() {
	const store = useStore();
	const inbox = useResource(INBOX, (api) => api.listInbox({}));
	const botList = useBots();
	const { data } = inbox;
	const { data: bots } = botList;
	const missed = [inbox, botList].filter((read) => read.data === undefined);
	const show = useViewParam("show");
	const filter: Filter = show === "unread" || show === "done" ? show : "open";
	const setFilter = (next: Filter) => setViewParam("show", next === "open" ? null : next, { replace: true });
	const groups = groupInbox(data?.items ?? [], bots?.bots ?? [], filter);
	const update = (item: InboxItem, patch: Partial<Pick<InboxItem, "pinned" | "done" | "read">>) =>
		void store.api.updateInboxItem({ id: item.id, ...patch }).then(() => store.reload(INBOX));
	const open = (item: InboxItem) => {
		if (!item.read) update(item, { read: true });
		navigate(leadsTo(item).to);
	};
	return (
		<div className="kb-view">
			<div className="kb-view__inner">
				<h1 className="kb-view__title">Inbox</h1>
				<div className="kb-inbox__bar">
					<Chips
						label="Show"
						value={filter}
						onChange={(next) => setFilter(next as Filter)}
						items={[
							{ value: "open", label: "Waiting" },
							{ value: "unread", label: "Unread" },
							{ value: "done", label: "Done" },
						]}
					/>
					{groups.some((group) => group.items.some((item) => !item.read)) && (
						<Button
							variant="subtle"
							size="sm"
							onClick={() => void store.api.markInboxRead({}).then(() => store.reload(INBOX))}
						>
							Mark all read
						</Button>
					)}
				</div>
				<NotLoaded
					error={missed.find((read) => read.error)?.error}
					onRetry={() => missed.forEach((read) => read.reload())}
				/>
				{missed.length === 0 && groups.length === 0 && (
					<p className="kb-settings__hint">{filter === "done" ? "Nothing done yet." : "Nothing is waiting on you."}</p>
				)}
				{groups.map((group) => (
					<section key={group.key} className="kb-inbox__group" aria-label={group.title}>
						<h2 className="kb-inbox__group-title">
							{group.bot && (
								<span className="kb-inbox__avatar" data-avatar-box="">
									<BotAvatar bot={group.bot} size={18} />
								</span>
							)}
							{group.title}
						</h2>
						<ul className="kb-list">
							{group.items.map((item) => {
								const bot = bots?.bots.find((b) => b.id === item.botId);
								const { label } = leadsTo(item);
								return (
									<li key={item.id} className="kb-inbox__item" data-unread={item.read ? undefined : ""}>
										<button type="button" className="kb-list__row" onClick={() => open(item)}>
											<span
												className="kb-inbox__dot"
												{...(item.read ? { "aria-hidden": true } : { "aria-label": "Unread", "data-on": "" })}
											/>
											<span className="kb-list__main">
												<span className="kb-list__title">{item.title}</span>
												<span className="kb-list__meta">
													{group.key !== "pinned"
														? ""
														: `${bot?.name ?? (item.botId === "account" ? "Your account" : "A bot")} · `}
													{KIND_LABELS[item.kind]} · {formatStamp(item.createdAt)}
												</span>
												{item.detail && <span className="kb-list__detail">{item.detail}</span>}
											</span>
										</button>
										{label && !item.done && (
											<Button size="sm" className="kb-inbox__review" onClick={() => open(item)}>
												{label}
											</Button>
										)}
										<Menu
											label={`More actions for ${item.title}`}
											align="end"
											className="kb-inbox__menu"
											trigger={
												<button type="button" className="kb-inbox__more" aria-label={`More actions for ${item.title}`}>
													<MoreHorizontal size={16} />
												</button>
											}
										>
											<MenuItem
												icon={item.pinned ? <PinOff size={14} /> : <Pin size={14} />}
												onSelect={() => update(item, { pinned: !item.pinned })}
											>
												{item.pinned ? "Unpin" : "Pin"}
											</MenuItem>
											<MenuItem icon={<Circle size={12} />} onSelect={() => update(item, { read: !item.read })}>
												{item.read ? "Mark unread" : "Mark read"}
											</MenuItem>
											{!item.done && (
												<MenuItem icon={<Check size={14} />} onSelect={() => update(item, { done: true })}>
													Mark done
												</MenuItem>
											)}
										</Menu>
									</li>
								);
							})}
						</ul>
					</section>
				))}
				<TaskList tasks={data?.tasks ?? []} bots={bots?.bots ?? []} />
			</div>
		</div>
	);
}
