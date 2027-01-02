import { getPrefs } from "../framework/prefs.ts";
import { playReplySound, watching } from "../framework/reply-sound.ts";
import type { ApiClient, Avatar, Bot, Group, Section, ServerEvent, Template, WebSocketLike } from "@heygofer/protocol";
import { ApiError } from "@heygofer/protocol";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { type ChatBots, chatBots } from "./chat-bots.ts";
import { type BotCursor, cursorKey, type ScreenStep, screenStepKey, stepCursor, stepScreen } from "./cursor.ts";
import { type ChatDraft, ChatDesks, type WaitingRow } from "./drafts.ts";
import { TypedTexts } from "./typed.ts";
import { withTimeout } from "../framework/time.ts";
import { ThreadSocket, type ThreadTarget } from "./socket.ts";

type Entry = {
	data?: unknown;
	confirmed?: unknown;
	changes?: ((data: unknown) => unknown)[];
	error?: Error;
	pending?: Promise<void>;
	loader?: () => Promise<unknown>;
	asked?: number;
	begun?: number;
	shown?: number;
	next?: ReturnType<typeof setTimeout>;
};

const LOAD_RETRIES = 3;

const HIDDEN_REFRESH_MS = 5_000;

const SAVE_MS = 30_000;

export const SEND_FILES_MS = 120_000;

const JUST_BEGUN_MS = 1_000;

export const answerInTime = <T>(answer: Promise<T>, late: (answer?: T) => void, ms = SAVE_MS): Promise<T> =>
	withTimeout(answer, ms, () => {
		answer.then(late, () => late());
		return new ApiError(0, "timeout", "The server did not answer, so this may not be saved. Try again.");
	});

const FIXED_KEYS = ["link:", "file:", "page-versions:", "instructions:", "bot-tools:", "catch-up"];

type UnmadeBot = { name: string; avatar: Avatar; template?: Template | undefined };

export class BotsStore {
	readonly api: ApiClient;
	readonly socket: ThreadSocket;
	readonly desks = new ChatDesks();
	readonly typed = new TypedTexts();
	unmadeBot: UnmadeBot | undefined;
	private readonly entries = new Map<string, Entry>();
	private readonly saves = new Map<string, Promise<unknown>>();
	private readonly listeners = new Set<() => void>();
	private version = 0;
	private inChats: ChatBots = new Map();
	private inChatsOf: readonly Bot[] | undefined;
	private clearing: Promise<unknown> = Promise.resolve();

	constructor(api: ApiClient, socket: ThreadSocket) {
		this.api = api;
		this.socket = socket;
		socket.onEvent((event) => this.applyEvent(event));
		socket.onKept?.((message, delivered) => void this.desks.restore(message, delivered));
		socket.onReady?.((resumed) => resumed && this.refreshAll());
		socket.onSubmit?.((target) => {
			if ("botId" in target && this.peek<string>(KEPT_UNREAD) === target.botId)
				this.set<string>(KEPT_UNREAD, () => undefined);
		});
		if (typeof document !== "undefined") {
			let hiddenAt: number | undefined;
			document.addEventListener("visibilitychange", () => {
				if (document.visibilityState === "hidden") hiddenAt = Date.now();
				else if (hiddenAt !== undefined && Date.now() - hiddenAt >= HIDDEN_REFRESH_MS) {
					hiddenAt = undefined;
					this.socket.resume();
					this.socket.confirmViews();
					this.refreshAll();
				} else hiddenAt = undefined;
			});
		}
	}

	chatBots(bots: readonly Bot[]): ChatBots {
		if (bots !== this.inChatsOf) this.inChats = chatBots(this.inChats, bots);
		this.inChatsOf = bots;
		return this.inChats;
	}

	async clearMark(seen: Bot | Group): Promise<void> {
		const clear =
			"memberIds" in seen
				? this.api.markGroupRead({ groupId: seen.id, seen: seen.unread })
				: this.api.markUnread({ botId: seen.id, unread: false, seen: seen.unread });
		this.clearing = clear.catch(() => undefined);
		await clear;
	}

	async markUnread(botId: string, unread: boolean): Promise<Bot> {
		await this.clearing;
		return this.api.markUnread({ botId, unread });
	}

	keepUnmadeBot(bot?: UnmadeBot): void {
		this.unmadeBot = bot;
	}

	refreshAll(): void {
		for (const key of this.entries.keys()) if (!FIXED_KEYS.some((prefix) => key.startsWith(prefix))) this.reload(key);
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	snapshot = (): number => this.version;

	read<T>(key: string, loader: () => Promise<T>): Entry {
		let entry = this.entries.get(key);
		if (!entry) {
			entry = { loader, begun: Date.now() };
			this.entries.set(key, entry);
			this.load(key, entry);
		}
		return entry;
	}

	peek<T>(key: string): T | undefined {
		return this.entries.get(key)?.data as T | undefined;
	}

	confirmed<T>(key: string): T | undefined {
		return this.entries.get(key)?.confirmed as T | undefined;
	}

	reload(key: string): void {
		const entry = this.entries.get(key);
		if (entry?.loader) this.load(key, entry);
	}

	reloadAll(prefix: string): void {
		for (const key of this.entries.keys()) if (key.startsWith(prefix)) this.reload(key);
	}

	reloadOpened(prefix: string): void {
		for (const [key, { begun = 0, pending, data }] of this.entries) {
			const justBegun = pending && data === undefined && Date.now() - begun < JUST_BEGUN_MS;
			if (key.startsWith(prefix) && !justBegun) this.reload(key);
		}
	}

	set<T>(key: string, update: (current: T | undefined) => T | undefined): void {
		const entry = this.entries.get(key) ?? {};
		this.entries.set(key, entry);
		const before = entry.confirmed as T | undefined;
		const next = update(before);
		this.confirm(
			entry,
			key === BOTS || key === ARCHIVED_BOTS
				? withNewerMarks(before as BotList | undefined, next as BotList | undefined)
				: next,
		);
	}

	private confirm(entry: Entry, confirmed: unknown): void {
		entry.confirmed = confirmed;
		entry.data =
			confirmed === undefined
				? undefined
				: (entry.changes ?? []).reduce<unknown>((data, change) => change(data), confirmed);
		this.changed();
	}

	async save<T>(
		key: string,
		change: (current: T) => T,
		send: (next: T, current: T) => Promise<unknown>,
	): Promise<void> {
		const entry = this.entries.get(key);
		if (entry?.data === undefined)
			throw new ApiError(0, "not_loaded", "This has not loaded yet. Try again in a moment.");
		const step = (data: unknown) => change(data as T);
		entry.shown = entry.asked;
		entry.changes = [...(entry.changes ?? []), step];
		this.confirm(entry, entry.confirmed);
		const before = this.saves.get(key) ?? Promise.resolve();
		const turn = before
			.catch(() => undefined)
			.then(async () => {
				let saved = false;
				try {
					const current = entry.confirmed as T;
					await answerInTime(send(change(current), current), () => this.reload(key));
					saved = true;
				} finally {
					entry.changes = entry.changes?.filter((one) => one !== step);
					this.confirm(entry, saved ? step(entry.confirmed) : entry.confirmed);
				}
			});
		this.saves.set(key, turn);
		try {
			await turn;
		} finally {
			if (this.saves.get(key) === turn) {
				this.saves.delete(key);
				this.reload(key);
			}
		}
	}

	private load(key: string, entry: Entry, attempt = 0): void {
		const loader = entry.loader;
		if (!loader || this.saves.has(key)) return;
		clearTimeout(entry.next);
		const asked = (entry.asked = (entry.asked ?? 0) + 1);
		entry.pending = loader().then(
			(data) => {
				if (asked === entry.asked) entry.pending = entry.next = undefined;
				if (asked <= (entry.shown ?? 0)) return;
				entry.shown = asked;
				entry.error = undefined;
				this.confirm(entry, key === BOTS ? withNewerMarks(entry.confirmed as BotList, data as BotList) : data);
			},
			(error: unknown) => {
				if (asked !== entry.asked) return;
				entry.pending = entry.next = undefined;
				if (asked <= (entry.shown ?? 0)) return;
				entry.error = error instanceof Error ? error : new Error(String(error));
				const transient = !(error instanceof ApiError) || error.status >= 500 || error.code === "bad_response";
				entry.next =
					transient && attempt < LOAD_RETRIES
						? setTimeout(
								() => {
									if (this.entries.get(key) === entry && !entry.pending) this.load(key, entry, attempt + 1);
								},
								1000 * 2 ** attempt,
							)
						: undefined;
				this.changed();
			},
		);
	}

	private changed(): void {
		this.version++;
		for (const listener of this.listeners) listener();
	}

	private botsMayComeOld(): boolean {
		return this.saves.has(BOTS) || this.entries.get(BOTS)?.pending !== undefined;
	}

	private applyEvent(event: ServerEvent): void {
		if (event.kind === "bot") {
			if (this.botsMayComeOld()) this.reload(BOTS);
			else this.set<BotList>(BOTS, (list) => list && { ...list, bots: upsert(list.bots, event.bot) });
			this.reload(ARCHIVED_BOTS);
			this.reloadAll("managed:");
		} else if (event.kind === "bot-removed") {
			this.set<BotList>(BOTS, (list) => list && { ...list, bots: list.bots.filter((b) => b.id !== event.botId) });
			this.reload(ARCHIVED_BOTS);
			this.reloadAll("managed:");
		} else if (event.kind === "bot-status") {
			const { kind: _, botId, ...change } = event;
			this.reload("api-tasks");
			for (const key of [BOTS, ARCHIVED_BOTS])
				if (this.peek(key))
					this.set<BotList>(
						key,
						(list) => list && { ...list, bots: list.bots.map((b) => (b.id === botId ? { ...b, ...change } : b)) },
					);
			if (this.botsMayComeOld()) this.reload(BOTS);
		} else if (event.kind === "bot-activity") {
			if (getPrefs().replySound && !watching(event.botId)) playReplySound();
			this.reload(`files:${event.botId}:bot-output`);
			this.reload(`notes:${event.botId}`);
			this.reloadAll("skills:");
			this.reload(`open-work:${event.botId}`);
			this.reload("memory:shared");
			this.reload(`saved-steps:${event.botId}`);
			this.reloadAll(`exchange:${event.botId}:`);
			this.reload("api-tasks");
			this.reload("usage");
			this.reload("usage-caps");
			this.reload("billing");
			this.set<BotList>(
				BOTS,
				(list) =>
					list && {
						...list,
						bots: list.bots.map((b) =>
							b.id === event.botId ? { ...b, preview: event.preview, lastActivityAt: event.at } : b,
						),
					},
			);
		} else if (event.kind === "group") {
			this.set<BotList>(BOTS, (list) => list && { ...list, groups: upsert(list.groups, event.group) });
			if (this.botsMayComeOld()) this.reload(BOTS);
		} else if (event.kind === "computer")
			this.set(event.botId ? `${COMPUTER}:${event.botId}` : COMPUTER, () => event.state);
		else if (event.kind === "cursor")
			this.set<BotCursor>(cursorKey(event.botId), (prev) => stepCursor(prev, event, performance.now()));
		else if (event.kind === "screen-step")
			this.set<ScreenStep>(screenStepKey(event.botId), (prev) => stepScreen(prev, event.label, performance.now()));
		else if (event.kind === "routines") {
			this.reloadAll("routines:");
			this.reloadAll("routine:");
			this.reloadAll("routine-calendar:");
			this.reloadAll("runs:");
		} else if (event.kind === "inbox") {
			this.reload(INBOX);
			this.reload(ENDED_APPS);
		} else if (event.kind === "approval") this.reload(INBOX);
		else if (event.kind === "page") {
			this.reload(`page:${event.pageId}`);
			this.reload("pages");
		}
	}
}

export interface BotList {
	bots: Bot[];
	groups: Group[];
	sections: Section[];
	pins: string[];
}

export const BOTS = "bots";
export const ARCHIVED_BOTS = "bots:archived";
export const KEPT_UNREAD = "kept-unread";
export const INBOX = "inbox";
export const ENDED_APPS = "ended-apps";
export const COMPUTER = "computer";
export const computerKey = (bot: { id: string; privateComputer?: boolean } | undefined) =>
	bot?.privateComputer ? `${COMPUTER}:${bot.id}` : COMPUTER;

function upsert<T extends { id: string }>(list: T[], item: T): T[] {
	return list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item];
}

const withNewerMarks = (before: BotList | undefined, next: BotList | undefined): BotList | undefined =>
	before && next
		? { ...next, bots: newerMarks(before.bots, next.bots), groups: newerMarks(before.groups, next.groups) }
		: next;

function newerMarks<T extends Bot | Group>(before: readonly T[], next: readonly T[]): T[] {
	const known = new Map(before.map((item) => [item.id, item]));
	return next.map((item) => {
		const { unread = 0, unreadRev = 0 } = known.get(item.id) ?? {};
		return unreadRev > (item.unreadRev ?? 0) ? { ...item, unread, unreadRev } : item;
	});
}

export const StoreContext = createContext<BotsStore | null>(null);

export function useStore(): BotsStore {
	const store = useContext(StoreContext);
	if (!store) throw new Error("useStore needs a BotsApp above it");
	return store;
}

export interface Resource<T> {
	data: T | undefined;
	error: Error | undefined;
	loading: boolean;
	retrying: boolean;
	reload: () => void;
}

export function useBotsStore(api: ApiClient, connect: () => WebSocketLike, accountId?: string): BotsStore {
	const store = useMemo(
		() =>
			new BotsStore(
				api,
				new ThreadSocket(
					connect,
					async () => (await api.issueTicket({ scope: "socket" })).ticket,
					undefined,
					accountId,
				),
			),
		[api, connect, accountId],
	);
	// React runs this twice in development (setup, cleanup, setup), so setup reopens what cleanup closed.
	useEffect(() => {
		store.socket.reopen();
		return () => store.socket.close();
	}, [store]);
	return store;
}

export function useReloadOnOpen(prefixes: readonly string[], alsoWhen: readonly unknown[] = []): void {
	const store = useStore();
	const wanted = JSON.stringify(prefixes);
	const when = JSON.stringify(alsoWhen);
	const last = useRef({ wanted, when });
	useEffect(() => {
		const changed = last.current.wanted === wanted && last.current.when !== when;
		last.current = { wanted, when };
		for (const prefix of JSON.parse(wanted) as string[])
			if (changed) store.reloadAll(prefix);
			else store.reloadOpened(prefix);
	}, [store, wanted, when]);
}

export function useResource<T>(key: string | null, loader: (api: ApiClient) => Promise<T>): Resource<T> {
	const store = useStore();
	useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
	const entry = key ? store.read(key, () => loader(store.api)) : undefined;
	const reload = useCallback(() => key && store.reload(key), [store, key]);
	return {
		data: entry?.data as T | undefined,
		error: entry?.error,
		loading: Boolean(entry?.pending) && entry?.data === undefined,
		retrying: entry?.error !== undefined && entry.next !== undefined,
		reload,
	};
}

export function useBots(): Resource<BotList> {
	return useResource(BOTS, (api) => api.listBots({}));
}

export function useChatBots(): ChatBots {
	const store = useStore();
	const { data } = useBots();
	return useMemo(() => store.chatBots(data?.bots ?? []), [store, data]);
}

export function useBot(id: string | undefined): Bot | undefined {
	return useBots().data?.bots.find((bot) => bot.id === id);
}

export const useConversation = (target: ThreadTarget | undefined) => useThread(target, viewOf);

export const useChatCurrent = (target: ThreadTarget | undefined) => useThread(target, isCurrent) === true;

const viewOf = (socket: ThreadSocket, thread: ThreadTarget) => socket.view(thread);
const isCurrent = (socket: ThreadSocket, thread: ThreadTarget) => socket.current(thread);

function useThread<T>(
	target: ThreadTarget | undefined,
	part: (socket: ThreadSocket, thread: ThreadTarget) => T,
): T | undefined {
	const store = useStore();
	const botId = target && "botId" in target ? target.botId : undefined;
	const groupId = target && "groupId" in target ? target.groupId : undefined;
	const thread = useMemo<ThreadTarget | undefined>(
		() => (botId !== undefined ? { botId } : groupId !== undefined ? { groupId } : undefined),
		[botId, groupId],
	);
	const subscribe = useCallback(
		(onChange: () => void) => (thread ? store.socket.watch(thread, onChange) : () => undefined),
		[store, thread],
	);
	const read = useCallback(() => (thread ? part(store.socket, thread) : undefined), [store, thread, part]);
	return useSyncExternalStore(subscribe, read, read);
}

export function useOffline(graceMs: number): boolean {
	const store = useStore();
	const [offline, setOffline] = useState(false);
	useEffect(() => {
		let grace: ReturnType<typeof setTimeout> | undefined;
		const down = store.socket.onDisconnect(() => {
			clearTimeout(grace);
			grace = setTimeout(() => setOffline(true), graceMs);
		});
		const up = store.socket.onReady(() => {
			clearTimeout(grace);
			setOffline(false);
		});
		const out = store.socket.onSignedOut(() => {
			clearTimeout(grace);
			setOffline(false);
		});
		return () => {
			clearTimeout(grace);
			down();
			up();
			out();
		};
	}, [store, graceMs]);
	return offline;
}

export function useSocketErrors(listener: (code: string) => void): void {
	const store = useStore();
	const latest = useRef(listener);
	useLayoutEffect(() => {
		latest.current = listener;
	});
	useEffect(() => store.socket.onError((code) => latest.current(code)), [store]);
}

export function useDraft(key: string): [ChatDraft, (change: (draft: ChatDraft) => Partial<ChatDraft>) => void] {
	const { desks } = useStore();
	const read = () => desks.read(key).draft;
	const change = useCallback((how: (draft: ChatDraft) => Partial<ChatDraft>) => desks.draft(key, how), [desks, key]);
	return [useSyncExternalStore(desks.subscribe, read, read), change];
}

export function useSetupStep(key: string): boolean {
	const { desks } = useStore();
	const read = () => desks.read(key).draft.setup ?? false;
	return useSyncExternalStore(desks.subscribe, read, read);
}

export function useUploading(key: string): string[] {
	const { desks } = useStore();
	const read = () => desks.read(key).uploading;
	return useSyncExternalStore(desks.subscribe, read, read)?.flat() ?? [];
}

export function usePending(key: string): readonly WaitingRow[] | undefined {
	const { desks } = useStore();
	const read = () => desks.read(key).pending;
	return useSyncExternalStore(desks.subscribe, read, read);
}

export function useSignedOut(listener: () => void): void {
	const store = useStore();
	const latest = useRef(listener);
	useLayoutEffect(() => {
		latest.current = listener;
	});
	useEffect(() => store.socket.onSignedOut(() => latest.current()), [store]);
}

export interface BotsClient {
	api: ApiClient;
	connect: () => WebSocketLike;
}

export function useTyped(
	key: string,
	saved: string,
	confirmed = saved,
): [text: string, type: (text: string) => void, keep: (sent: string, save: Promise<unknown>) => Promise<void>] {
	const { typed } = useStore();
	const read = () => typed.get(key);
	const text = useSyncExternalStore(typed.subscribe, read, read);
	const isSaving = () => typed.saving(key);
	const saving = useSyncExternalStore(typed.subscribe, isSaving, isSaving);
	useEffect(() => {
		if (!saving && text === confirmed) typed.set(key, undefined);
	}, [typed, key, saving, text, confirmed]);
	return [
		text ?? saved,
		(next) => typed.set(key, next === confirmed && !typed.saving(key) ? undefined : next),
		(sent, save) => typed.keep(key, sent, save),
	];
}

export function useLive<T>(key: string): T | undefined {
	const store = useStore();
	useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
	return store.peek<T>(key);
}
