import { type Account, type Section, unreadAfter } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { readDoc, updateDoc } from "./docs.ts";

export type BotFlags = {
	pinned?: boolean;
	archived?: boolean;
	paused?: boolean;
	sectionId?: string;
	unread?: number;
	unreadRev?: number;
	needsYou?: boolean;
	main?: boolean;
};
export type GroupFlags = {
	pinned?: boolean;
	unread?: number;
	unreadRev?: number;
	needsYou?: boolean;
	autoAnswer?: boolean;
};
type Marks = Required<Pick<BotFlags, "unread" | "unreadRev">>;
export type Sidebar = {
	sections: Section[];
	pins?: string[];
	bots: Record<string, BotFlags>;
	groups: Record<string, GroupFlags>;
};
export type Profile = Pick<Account, "timeZone" | "helperModels"> & {
	name?: string;
	defaultModel?: Account["defaultModel"];
	favoriteModels?: Account["favoriteModels"];
	keptOutApps?: string[];
	usageCaps?: Account["usageCaps"];
	talkingStyle?: Account["talkingStyle"];
	quickUpdates?: boolean;
	routinesInChat?: boolean;
};

const marked = (flags: { unread?: number; unreadRev?: number } | undefined, unread: number) => ({
	unread,
	unreadRev: (flags?.unreadRev ?? 0) + 1,
});

const SIDEBAR = (): Sidebar => ({ sections: [], bots: {}, groups: {} });
const PROFILE = (): Profile => ({ timeZone: "UTC", helperModels: {} });

export class AccountState {
	readonly #sql: Sql;
	readonly #accountId: string;

	constructor(sql: Sql, accountId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
	}

	profile(): Promise<Profile> {
		return readDoc(this.#sql, this.#accountId, "profile", PROFILE);
	}
	updateProfile(patch: Partial<Profile>): Promise<Profile> {
		return updateDoc(this.#sql, this.#accountId, "profile", PROFILE, (profile) => ({ ...profile, ...patch }));
	}

	sidebar(): Promise<Sidebar> {
		return readDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR);
	}
	async setBotFlags(botId: string, flags: BotFlags): Promise<void> {
		await updateDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR, (sidebar) => {
			const before = sidebar.bots[botId];
			sidebar.bots[botId] = {
				...before,
				...flags,
				...(flags.unread === undefined ? {} : marked(before, flags.unread)),
			};
			if (flags.sectionId !== undefined)
				for (const section of sidebar.sections) {
					section.itemIds = section.itemIds.filter((id) => id !== botId);
					if (section.id === flags.sectionId) section.itemIds.push(botId);
				}
		});
	}
	async raiseUnread(kind: "bots" | "groups", id: string): Promise<Marks | undefined> {
		let archived = false;
		const marks = await this.#mark(kind, id, (unread, item) => {
			archived = item !== undefined && "archived" in item && item.archived === true;
			return archived ? unread : unread + 1;
		});
		return archived ? undefined : marks;
	}
	lowerUnread(kind: "bots" | "groups", id: string, seen?: number): Promise<Marks> {
		return this.#mark(kind, id, (unread) => unreadAfter(unread, seen));
	}
	markUnread(botId: string): Promise<Marks> {
		return this.#mark("bots", botId, (unread) => Math.max(1, unread));
	}
	async #mark(
		kind: "bots" | "groups",
		id: string,
		next: (unread: number, item: BotFlags | GroupFlags | undefined) => number,
	): Promise<Marks> {
		const { [kind]: items } = await updateDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR, (sidebar) => {
			const before = sidebar[kind][id];
			sidebar[kind][id] = { ...before, ...marked(before, next(before?.unread ?? 0, before)) };
		});
		const { unread = 0, unreadRev = 0 } = items[id] ?? {};
		return { unread, unreadRev };
	}
	async setGroupFlags(groupId: string, flags: GroupFlags): Promise<void> {
		await updateDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR, (sidebar) => {
			sidebar.groups[groupId] = { ...sidebar.groups[groupId], ...flags };
		});
	}
	async setPins(itemIds: string[]): Promise<string[]> {
		await updateDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR, (sidebar) => {
			sidebar.pins = itemIds;
		});
		return itemIds;
	}
	async setSections(sections: Section[]): Promise<Section[]> {
		await updateDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR, (sidebar) => {
			sidebar.sections = sections;
			const placed = new Map(sections.flatMap((section) => section.itemIds.map((id) => [id, section.id] as const)));
			for (const [id, flags] of Object.entries(sidebar.bots)) {
				const sectionId = placed.get(id);
				if (sectionId) flags.sectionId = sectionId;
				else delete flags.sectionId;
			}
		});
		return sections;
	}
}
