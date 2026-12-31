import type { Database, ObjectStorage } from "@heygofer/ports";
import { type ArchiveManifest, openArchive, sealArchive } from "../vault/archive.ts";
import { accountDataKey } from "../vault/keys.ts";
import type { ComputerProvider } from "./provider.ts";

export interface WorkspaceStore {
	database: Database;
	storage: ObjectStorage;
	kek: CryptoKey;
}

const homeOf = (accountId: string, botId?: string) =>
	`computers/${accountId}/${botId ? `bots/${encodeURIComponent(botId)}/` : ""}`;

const prefixOf = (accountId: string, generation: number, botId?: string) =>
	`${homeOf(accountId, botId)}${String(generation).padStart(8, "0")}/`;

const storageIdOf = (accountId: string, botId?: string) => `workspace:${accountId}${botId ? `:${botId}` : ""}`;

const keyOf = (store: WorkspaceStore, accountId: string) =>
	store.database.account(accountId, (sql) => accountDataKey(sql, store.kek, accountId));

export async function saveWorkspace(
	store: WorkspaceStore,
	accountId: string,
	generation: number,
	source: AsyncIterable<Uint8Array>,
	botId?: string,
): Promise<ArchiveManifest> {
	const prefix = prefixOf(accountId, generation, botId);
	if (await store.storage.has(`${prefix}manifest`))
		throw new Error(`workspace generation ${generation} already exists`);
	const sealed = sealArchive(await keyOf(store, accountId), source, {
		storageId: storageIdOf(accountId, botId),
		generation,
	});
	const keyAt = (index: number) => `${prefix}${String(index).padStart(8, "0")}`;
	const probe = `${homeOf(accountId, botId)}probe`;
	let count = 0;
	try {
		await store.storage.put(probe, new Uint8Array());
		for await (const segment of sealed.segments) await store.storage.put(keyAt(count++), segment);
		if (count === 0) throw new Error("the computer sent an empty workspace");
		const manifest = await sealed.manifest;
		await store.storage.put(`${prefix}manifest`, new TextEncoder().encode(JSON.stringify(manifest)));
		return manifest;
	} catch (error) {
		const stored = Array.from({ length: count }, (_, index) => keyAt(index));
		await store.storage
			.delete([probe, `${prefix}manifest`, ...stored])
			.catch((failure: unknown) => console.error(`${prefix}: the rest of a failed save`, failure));
		throw error;
	}
}

export class UnreadableSave extends Error {
	constructor(reason: string, options?: ErrorOptions) {
		super(reason, options);
		this.name = "UnreadableSave";
	}
}

export async function* openWorkspace(
	store: WorkspaceStore,
	accountId: string,
	generation: number,
	botId?: string,
): AsyncIterable<Uint8Array> {
	const prefix = prefixOf(accountId, generation, botId);
	const key = await keyOf(store, accountId);
	const stored = await store.storage.get(`${prefix}manifest`);
	if (!stored) throw new UnreadableSave(`no workspace generation ${generation}`);
	const manifest = new TextDecoder().decode(await collect(stored));
	const storage = store.storage;
	let answered = true;
	async function* segments(): AsyncIterable<Uint8Array> {
		for (let index = 0; ; index++) {
			answered = false;
			const object = await storage.get(`${prefix}${String(index).padStart(8, "0")}`);
			const segment = object && (await collect(object));
			answered = true;
			if (!segment) return;
			yield segment;
		}
	}
	try {
		yield* openArchive(key, segments(), JSON.parse(manifest) as ArchiveManifest);
	} catch (error) {
		throw answered ? new UnreadableSave((error as Error).message, { cause: error }) : error;
	}
}

export async function checkWorkspace(
	store: WorkspaceStore,
	accountId: string,
	generation: number,
	botId?: string,
): Promise<void> {
	const pieces = openWorkspace(store, accountId, generation, botId)[Symbol.asyncIterator]();
	while (!(await pieces.next()).done);
}

export async function storesWorkspace(
	store: Pick<WorkspaceStore, "storage">,
	accountId: string,
	botId?: string,
): Promise<boolean> {
	const home = homeOf(accountId, botId);
	for await (const key of store.storage.list(home)) if (/^\d{8}\//.test(key.slice(home.length))) return true;
	return false;
}

export async function restoreWorkspace(
	store: WorkspaceStore,
	provider: Pick<ComputerProvider, "importWorkspace">,
	computer: string,
	accountId: string,
	generation: number,
	botId?: string,
): Promise<void> {
	let unreadable: UnreadableSave | undefined;
	async function* files() {
		try {
			yield* openWorkspace(store, accountId, generation, botId);
		} catch (error) {
			if (error instanceof UnreadableSave) unreadable = error;
			throw error;
		}
	}
	try {
		await provider.importWorkspace(computer, files());
		if (unreadable) throw unreadable;
	} catch (error) {
		throw unreadable ?? error;
	}
}

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for await (const part of chunks) parts.push(part);
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}
