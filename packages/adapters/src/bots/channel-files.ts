import type { UserInput } from "@knightcode/durable";
import { type FileStore, putFile } from "@heygofer/core/files";
import { type ChannelLink, FileWithheld, type InboundAttachment } from "@heygofer/core/channels";

/** A chat message keeps at most this many files, each at most this large (Telegram's own download limit). */
export const CHANNEL_FILES_MAX = 10;
export const CHANNEL_FILE_MAX = 20 * 1024 * 1024;

export interface ChannelFilesConfig {
	files: FileStore;
	transcribe(accountId: string, fileId: string): Promise<string>;
	content(accountId: string, botId: string, text: string, fileIds: readonly string[]): Promise<UserInput>;
}

export interface ReceivedFiles {
	heard: string[];
	kept: { id: string; name: string }[];
}

export async function receiveChannelFiles(
	config: ChannelFilesConfig,
	link: Pick<ChannelLink, "accountId" | "botId">,
	attachments: readonly InboundAttachment[],
	room = CHANNEL_FILES_MAX,
): Promise<ReceivedFiles> {
	const received: ReceivedFiles = { heard: [], kept: [] };
	const missed = (error: unknown): undefined =>
		void console.error(`bot ${link.botId}: a file sent in a chat app was not fetched`, error);
	for (const [index, sent] of attachments.entries()) {
		const attachment = (index < room && (await sent.find?.(link.accountId).catch(missed))) || sent;
		const what = attachment.voice ? "A voice note" : attachment.name;
		if (index >= room) {
			received.heard.push(`(${what} was not kept: a message keeps at most ${CHANNEL_FILES_MAX} files.)`);
			continue;
		}
		if ((attachment.size ?? 0) > CHANNEL_FILE_MAX) {
			received.heard.push(`(${what} was not kept: files go up to 20 MB.)`);
			continue;
		}
		const bytes = await attachment.load(link.accountId).catch((error: unknown) => {
			missed(error);
			return error instanceof FileWithheld ? error : undefined;
		});
		if (bytes instanceof Error) {
			received.heard.push(`(${what} could not be fetched. ${bytes.message}.)`);
			continue;
		}
		if (!bytes?.byteLength || bytes.byteLength > CHANNEL_FILE_MAX) {
			received.heard.push(
				bytes?.byteLength
					? `(${what} was not kept: files go up to 20 MB.)`
					: `(${what} could not be fetched from the chat app.)`,
			);
			continue;
		}
		const ref = await putFile(
			config.files,
			link.accountId,
			{ name: attachment.name, kind: "attachment", botId: link.botId, mime: attachment.mime },
			bytes,
		);
		if (!attachment.voice) {
			received.kept.push({ id: ref.id, name: ref.name });
			continue;
		}
		const words = await config.transcribe(link.accountId, ref.id).then(
			(text) => ({ text }),
			(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
		);
		received.heard.push(
			"text" in words
				? words.text
					? `(Voice note, library file ${ref.id}, transcribed:)\n${words.text}`
					: `(A voice note, library file ${ref.id}, with no words in it.)`
				: `(A voice note, library file ${ref.id}, that could not be transcribed: ${words.error}.)`,
		);
	}
	return received;
}
