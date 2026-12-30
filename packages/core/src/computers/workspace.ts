import type { Database, ObjectStorage } from "@heygofer/ports";
import { type ArchiveManifest, openArchive, sealArchive } from "../vault/archive.ts";
import { accountDataKey } from "../vault/keys.ts";

export interface WorkspaceStore {
	database: Database;
	storage: ObjectStorage;
	kek: CryptoKey;
}

const prefixOf = (accountId: string, generation: number, botId?: string) =>
	`computers/${accountId}/${botId ? `bots/${encodeURIComponent(botId)}/` : ""}${String(generation).padStart(8, "0")}/`;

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
	let count = 0;
	try {
		await store.storage.put(keyAt(0), new Uint8Array());
		for await (const segment of sealed.segments) await store.storage.put(keyAt(count++), segment);
		if (count === 0) throw new Error("the computer sent an empty workspace");
		const manifest = await sealed.manifest;
		await store.storage.put(`${prefix}manifest`, new TextEncoder().encode(JSON.stringify(manifest)));
		return manifest;
	} catch (error) {
		const stored = Array.from({ length: Math.max(count, 1) }, (_, index) => keyAt(index));
		await store.storage
			.delete([`${prefix}manifest`, ...stored])
			.catch((failure: unknown) => console.error(`${prefix}: the rest of a failed save`, failure));
		throw error;
	}
}

export async function* openWorkspace(
	store: WorkspaceStore,
	accountId: string,
	generation: number,
	botId?: string,
): AsyncIterable<Uint8Array> {
	const prefix = prefixOf(accountId, generation, botId);
	const stored = await store.storage.get(`${prefix}manifest`);
	if (!stored) throw new Error(`no workspace generation ${generation}`);
	const manifest = JSON.parse(new TextDecoder().decode(await collect(stored))) as ArchiveManifest;
	const storage = store.storage;
	async function* segments(): AsyncIterable<Uint8Array> {
		for (let index = 0; ; index++) {
			const object = await storage.get(`${prefix}${String(index).padStart(8, "0")}`);
			if (!object) return;
			yield await collect(object);
		}
	}
	yield* openArchive(await keyOf(store, accountId), segments(), manifest);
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
