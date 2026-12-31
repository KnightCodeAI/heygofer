import type { FileRef } from "@heygofer/protocol";
import { defineTool } from "@knightcode/durable";
import { obj, str } from "@knightcode/schema";
import { ownWords } from "../web/own-words.ts";
import { type FileStore, getFile, listFiles } from "./files.ts";

const KNOWLEDGE_MAX = 50_000;

export interface Knowledge {
	list(): Promise<FileRef[]>;
	read(name: string): Promise<string | undefined>;
}

export function botKnowledge(store: FileStore, accountId: string, botId: string): Knowledge {
	const list = () => store.database.account(accountId, (sql) => listFiles(sql, { botId, kind: "knowledge" }));
	return {
		list,
		read: async (name) => {
			const file = (await list()).find((candidate) => candidate.name === name);
			const found = file && (await getFile(store, accountId, file.id));
			return found ? new TextDecoder().decode(found.body) : undefined;
		},
	};
}

export async function knowledgeText(knowledge: Knowledge): Promise<string | undefined> {
	const files = await knowledge.list().catch(() => []);
	return files.length > 0
		? `Your knowledge files (read one with read_knowledge):\n${files.map((file) => `- ${file.name}`).join("\n")}`
		: undefined;
}

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

export function knowledgeTool(knowledge: Knowledge) {
	return defineTool({
		name: "read_knowledge",
		description: "Read one of your knowledge files by name.",
		deferred: true,
		parameters: obj({ name: str() }),
		execute: async ({ name }) => {
			const content = await knowledge.read(name);
			if (content === undefined) return ownWords("not found");
			return text(content.length > KNOWLEDGE_MAX ? `${content.slice(0, KNOWLEDGE_MAX)}\n…(truncated)` : content);
		},
	});
}
