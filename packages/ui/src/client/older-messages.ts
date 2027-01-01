import type { ConversationView, Entry, Reaction } from "@heygofer/protocol";

interface Stretch {
	entries: Entry[];
	from?: string;
}

export interface Kept {
	near?: Stretch;
	far?: Stretch;
}

export interface Gap {
	before: string;
	page: string;
	between: boolean;
}

export type ShownChat = ConversationView & { gaps?: Gap[] | undefined };

const idsOf = (entries: readonly Entry[]) => new Set(entries.map((entry) => entry.id));
const without = (entries: readonly Entry[], ids: ReadonlySet<string>) => entries.filter((entry) => !ids.has(entry.id));

function split(live: ConversationView): { cards: Entry[]; near: Entry[] } {
	const at = live.hasEarlier ? live.entries.findIndex((entry) => entry.id === live.from) : 0;
	const start = at < 0 ? live.entries.length : at;
	return { cards: live.entries.slice(0, start), near: live.entries.slice(start) };
}

export function shownOf(live: ConversationView, kept: Kept): ShownChat {
	if (!live.hasEarlier || live.from === undefined) return live;
	const { cards, near: newest } = split(live);
	const fresh = new Map(cards.map((card) => [card.id, card]));
	const updated = (entries: readonly Entry[]) => entries.map((entry) => fresh.get(entry.id) ?? entry);
	const near = [...updated(without(kept.near?.entries ?? [], idsOf(newest))), ...newest];
	const nearFrom = kept.near ? kept.near.from : live.from;
	const far = nearFrom === undefined ? [] : updated(kept.far?.entries ?? []);
	const loose = without(cards, idsOf([...near, ...far]));
	const begins = far[0]?.createdAt ?? Number.POSITIVE_INFINITY;
	const between = loose.filter((card) => card.createdAt >= begins);
	const older = loose.filter((card) => card.createdAt < begins);
	const gaps: Gap[] = [];
	if (far[0] && kept.far?.from !== undefined) gaps.push({ before: far[0].id, page: kept.far.from, between: false });
	if (nearFrom !== undefined) gaps.push({ before: near[0]?.id ?? nearFrom, page: nearFrom, between: far.length > 0 });
	const { from: _from, ...rest } = live;
	return {
		...rest,
		entries: [...older, ...far, ...between, ...near],
		hasEarlier: gaps.length > 0,
		...(gaps.length > 0 ? { gaps } : {}),
	};
}

export function keptOf(next: ConversationView, live: ConversationView, kept: Kept): Kept {
	if (!next.hasEarlier || next.from === undefined) return {};
	const before = [...(kept.near?.entries ?? []), ...split(live).near];
	const at = before.findIndex((entry) => entry.id === next.from);
	const far = kept.far ? { far: kept.far } : {};
	if (at <= 0) return at === 0 && kept.near ? kept : far;
	const from = kept.near ? kept.near.from : live.hasEarlier ? live.from : undefined;
	return { near: { entries: before.slice(0, at), ...(from === undefined ? {} : { from }) }, ...far };
}

export function withPage(kept: Kept, live: ConversationView, before: string, page: ConversationView): Kept {
	const next = page.hasEarlier && page.from !== undefined ? { from: page.from } : {};
	const ids = idsOf(page.entries);
	if (kept.far && before === kept.far.from)
		return { ...kept, far: { entries: [...page.entries, ...without(kept.far.entries, ids)], ...next } };
	if (before !== (kept.near ? kept.near.from : live.from)) return kept;
	const entries = [...page.entries, ...without(kept.near?.entries ?? [], ids)];
	const { far } = kept;
	if (!far || next.from === undefined) return { near: { entries, ...next } };
	if (!far.entries.some((entry) => ids.has(entry.id))) return { near: { entries, ...next }, far };
	const older = without(far.entries, ids);
	return { near: { entries: [...older, ...entries], ...(older.length > 0 ? stretchFrom(far) : next) } };
}

const stretchFrom = ({ from }: Stretch) => (from === undefined ? {} : { from });

export function withFound(kept: Kept, live: ConversationView, page: ConversationView): Kept {
	const next = page.hasEarlier && page.from !== undefined ? { from: page.from } : {};
	const near = [...(kept.near?.entries ?? []), ...split(live).near];
	const at = page.entries.findIndex((entry) => entry.id === near[0]?.id);
	if (at < 0) return { ...kept, far: { entries: page.entries, ...next } };
	const ids = idsOf(near);
	return { near: { entries: [...without(page.entries, ids), ...(kept.near?.entries ?? [])], ...next } };
}

export function withReactions(kept: Kept, entryId: string, reactions: Reaction[]): Kept {
	const change = (stretch: Stretch): Stretch => ({
		...stretch,
		entries: stretch.entries.map((entry) =>
			entry.kind === "message" && entry.id === entryId ? { ...entry, reactions } : entry,
		),
	});
	return { ...(kept.near ? { near: change(kept.near) } : {}), ...(kept.far ? { far: change(kept.far) } : {}) };
}

export const holds = (entries: readonly Entry[], id: string): boolean =>
	entries.some(
		(entry) =>
			entry.id === id ||
			(entry.kind === "routine-run" &&
				entry.messages.some((message) => message.id === id || `${entry.id}:${message.id}` === id)),
	);

export async function pageBefore(
	load: (before: string) => Promise<ConversationView>,
	before: string,
	shows: (entries: readonly Entry[]) => Entry[] = (entries) => [...entries],
): Promise<ConversationView> {
	let page = await load(before);
	while (shows(page.entries).length === 0 && page.hasEarlier && page.from !== undefined) {
		const earlier = await load(page.from);
		page = { ...earlier, entries: [...earlier.entries, ...page.entries] };
	}
	return page;
}

export function onlyShown(view: ShownChat, keep: (entries: readonly Entry[]) => Entry[]): ShownChat {
	const entries = keep(view.entries);
	if (!view.gaps) return { ...view, entries };
	const kept = idsOf(entries);
	const gaps = view.gaps.map((gap) => {
		const from = view.entries.findIndex((entry) => entry.id === gap.before);
		const next = view.entries.slice(Math.max(0, from)).find((entry) => kept.has(entry.id));
		return { ...gap, before: next?.id ?? "" };
	});
	return { ...view, entries, gaps };
}
