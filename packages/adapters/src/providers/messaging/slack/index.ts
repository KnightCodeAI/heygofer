import { hmac, hmacVerify, randomToken } from "@heygofer/core/auth";
import type {
	CardChoices,
	ChannelDelivery,
	ChannelLink,
	ChannelOutbound,
	ChannelSender,
	SlackChoice,
	SlackFile,
} from "@heygofer/core/channels";
import { bareEmoji, FileWithheld, speakerLine, splitMarkdown, tapData, toSlackMrkdwn } from "@heygofer/core/channels";
import { refused } from "../../../channels/refused.ts";

export interface SlackConfig {
	clientId?: string;
	clientSecret?: string;
	signingSecret?: string;
	apiUrl?: string;
	oauthUrl?: string;
	sessionSecret: string;
	appOrigin: string;
	token(accountId: string, team: string): Promise<string | undefined>;
	canRename?(accountId: string, team: string): Promise<boolean>;
}

export const SCOPES =
	"app_mentions:read,channels:history,channels:read,chat:write,chat:write.customize,files:read,files:write,groups:history,groups:read,im:history,im:write,reactions:read,reactions:write,users:read";
const STATE_TTL_MS = 10 * 60_000;
export const SLACK_NAME_TTL_MS = 10 * 60_000;
export const SLACK_BRIEF_TTL_MS = 60_000;
const SLACK_NAMES_HELD = 5_000;
const MEMBER_PAGES_MAX = 20;
const LOOKUP_WAIT_MS = 5_000;
const MEMBERS_WAIT_MS = 15_000;
const OUT_OF_TIME_TTL_MS = 20_000;
const LOOKUP_TRIES = 2;
const EVENT_WAITS = 3;
const SLACK_FAULTS: ReadonlySet<string | undefined> = new Set(["internal_error", "fatal_error", "service_unavailable"]);

const OUT_OF_TIME = Symbol("the pages did not all come in time");

type SlackAnswer = { asked: number; body: unknown; waits?: number };
export type SlackLearned = Map<string, SlackAnswer>;
type Ask = (path: string) => Promise<unknown>;
interface SlackQuestion<T> {
	key: string;
	look(ask: Ask): Promise<T | undefined>;
	keepFor(found: T): number;
	pages?: boolean;
}

export type SlackInstall =
	| {
			outcome: "installed";
			accountId: string;
			team: string;
			teamName?: string;
			token: string;
			scope?: string;
			ownerUserId?: string;
	  }
	| { outcome: "failed" | "expired" | "other_account" | "signed_out" };

const SLACK_EMOJI: Record<string, string> = {
	"❤": "heart",
	"👍": "+1",
	"👎": "-1",
	"😂": "joy",
	"🤣": "rolling_on_the_floor_laughing",
	"🎉": "tada",
	"🙏": "pray",
	"👀": "eyes",
	"🔥": "fire",
	"😢": "cry",
	"✅": "white_check_mark",
	"👌": "ok_hand",
	"💯": "100",
};

const unanswered = ({ body }: { body: unknown }) => body === undefined || body === OUT_OF_TIME;
const settled = (answer: SlackAnswer | undefined) =>
	answer && (!unanswered(answer) || (answer.waits ?? 0) >= EVENT_WAITS) ? answer : undefined;

export function slack(config: SlackConfig) {
	const api = config.apiUrl ?? "https://slack.com/api";
	const callbackUrl = `${config.appOrigin}/auth/slack/callback`;

	const read = async (token: string, path: string, signal: AbortSignal): Promise<unknown> => {
		for (let tries = 0; tries < LOOKUP_TRIES && !signal.aborted; tries++) {
			const response = await fetch(`${api}/${path}`, {
				headers: { authorization: `Bearer ${token}` },
				signal,
			}).catch(() => undefined);
			const body = (await response?.json().catch(() => undefined)) as { ok?: boolean; error?: string } | undefined;
			if (body && !SLACK_FAULTS.has(body.error)) return body.ok ? body : undefined;
		}
		return undefined;
	};

	const answers = new Map<string, { asked: number; until: number; found: unknown; late: boolean }>();
	const running = new Map<string, Promise<{ found: unknown; used: SlackLearned }>>();
	const keep = <T>(key: string, found: T, asked: number, keepMs: number, late = false): T => {
		const held = answers.get(key);
		const fuller = held && !held.late && (held.asked > asked || (late && held.until > asked));
		if (fuller || (held && late && held.asked > asked)) return held.found as T;
		answers.delete(key);
		if (answers.size >= SLACK_NAMES_HELD) answers.delete(answers.keys().next().value!);
		answers.set(key, { asked, until: asked + (late ? OUT_OF_TIME_TTL_MS : keepMs), found, late });
		return found;
	};
	const lookUp = async <T>(
		accountId: string,
		team: string,
		learned: SlackLearned,
		question: SlackQuestion<T>,
	): Promise<{ found: T | undefined; used: SlackLearned }> => {
		const used: SlackLearned = new Map();
		let since = Date.now();
		let late = false;
		const token = await config.token(accountId, team);
		if (!token) return { found: undefined, used };
		const allPages = question.pages ? AbortSignal.timeout(MEMBERS_WAIT_MS) : undefined;
		const found = await question.look(async (path) => {
			let answer = settled(learned.get(path));
			if (!answer) {
				const page = AbortSignal.timeout(LOOKUP_WAIT_MS);
				const asked = Date.now();
				const body = await read(token, path, allPages ? AbortSignal.any([allPages, page]) : page);
				answer = { asked, body: body ?? (allPages?.aborted ? OUT_OF_TIME : undefined) };
				if (body ? !question.pages : !page.aborted && !allPages?.aborted) return body;
			}
			used.set(path, answer);
			since = Math.min(since, answer.asked);
			late ||= answer.body === OUT_OF_TIME;
			return answer.body;
		});
		if (found === undefined) return { found, used };
		return { found: keep(question.key, found, since, question.keepFor(found), late), used };
	};
	const kept = async <T>(
		accountId: string,
		team: string,
		learned: SlackLearned,
		question: SlackQuestion<T>,
	): Promise<T | undefined> => {
		const held = answers.get(question.key);
		const joined = Date.now();
		let since = joined;
		let known = true;
		let asksAgain = false;
		let late = false;
		const already = await question.look(async (path) => {
			const answer = settled(learned.get(path));
			if (answer) since = Math.min(since, answer.asked);
			else known = false;
			asksAgain ||= !answer && learned.has(path);
			late ||= answer?.body === OUT_OF_TIME;
			return answer?.body;
		});
		const readInFull = known && !late && already !== undefined;
		if (held && held.until > joined && !readInFull && !(held.late && asksAgain)) return held.found as T;
		if (known) {
			if (already === undefined) return undefined;
			return keep(question.key, already, since, question.keepFor(already), late);
		}
		const own = `${accountId} ${question.key}`;
		let underway = running.get(own);
		if (!underway) {
			underway = lookUp(accountId, team, learned, question).finally(() => running.delete(own));
			running.set(own, underway);
		}
		const { found, used } = await underway;
		let waits = 0;
		for (const [path, answer] of used) {
			const before = learned.get(path);
			waits = Math.max(waits, before?.waits ?? 0);
			if (settled(before)) continue;
			if (unanswered(answer)) waits++;
			if (answer.body === OUT_OF_TIME) waits += answer.asked < joined ? 1 : EVENT_WAITS - 1;
			learned.set(path, { ...answer, waits });
		}
		return found as T | undefined;
	};
	const conversation = async (externalChat: string, ask: Ask) => {
		const asked = Date.now();
		const body = (await ask(`conversations.info?channel=${encodeURIComponent(externalChat.split(":")[1]!)}`)) as
			{ channel?: { name?: string; is_private?: boolean } } | undefined;
		const { name, is_private: isPrivate } = body?.channel ?? {};
		if (name !== undefined) keep(`${externalChat}:name`, name, asked, SLACK_NAME_TTL_MS);
		if (isPrivate !== undefined) keep(`${externalChat}:private`, isPrivate, asked, SLACK_BRIEF_TTL_MS);
		return body?.channel;
	};

	const deliver = async (
		accountId: string,
		externalChat: string,
		message: ChannelOutbound,
	): Promise<ChannelDelivery> => {
		const [team] = externalChat.split(":");
		const token = await config.token(accountId, team!);
		if (!token) return { ok: false, error: "the Slack app is not installed for this workspace", retryable: false };
		const [channel] = (message.replyTo ?? "").split(":");
		const target = channel || externalChat.split(":")[1]!;
		const renamed = message.speaker ? ((await config.canRename?.(accountId, team!)) ?? false) : false;
		const said = message.speaker && !renamed ? speakerLine(message.speaker, message.text) : message.text;
		const post = async (text: string, blocks?: unknown[]) => {
			const response = await fetch(`${api}/chat.postMessage`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
				body: JSON.stringify({
					channel: target,
					text,
					...(blocks ? { blocks } : {}),
					...(renamed ? { username: message.speaker } : {}),
				}),
			});
			return {
				response,
				body: (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; ts?: string },
			};
		};
		let ts: string | undefined;
		const { choices } = message;
		const texts = (said.trim() ? splitMarkdown(said, choices ? SECTION_LIMIT : 3_500) : []).map(toSlackMrkdwn);
		const carried = choices && texts.length > 0 && texts.at(-1)!.length <= SECTION_LIMIT;
		const posts: [string, unknown[] | undefined][] = texts.map((text, index) => [
			text,
			carried && index === texts.length - 1 ? choiceBlocks(text, choices) : undefined,
		]);
		if (choices && !carried) posts.push(["Tap an answer.", choiceBlocks("Tap an answer.", choices)]);
		for (const [text, blocks] of posts) {
			const { response, body } = await post(text, blocks);
			if (!body.ok) return refused("Slack", response, ts !== undefined, body.error ? ` (${body.error})` : "");
			ts ??= body.ts;
		}
		for (const image of message.images ?? [])
			if (
				!(await upload(api, token, target, { name: image.name, bytes: image.png, title: image.alt }).catch(() => false))
			)
				await post(image.fallback);
		let missed = 0;
		for (const audio of message.audio ?? []) {
			if (
				await upload(api, token, target, { name: audio.name, bytes: audio.bytes, title: "Voice note" }).catch(
					() => false,
				)
			)
				continue;
			const said = await post(audio.fallback).catch(() => undefined);
			if (!said?.body.ok) missed++;
		}
		if (missed && !message.text.trim() && !message.images?.length)
			return { ok: false, error: "the voice note did not get through", retryable: true };
		return { ok: true, ...(ts ? { messageId: ts } : {}) };
	};

	const sender: ChannelSender = {
		send: (link: ChannelLink, message: ChannelOutbound) => deliver(link.accountId, link.externalChat, message),
		async react(link, messageId, emoji) {
			const name = SLACK_EMOJI[bareEmoji(emoji)];
			const token = await config.token(link.accountId, link.externalChat.split(":")[0]!);
			const at = messageId.indexOf(":");
			if (!name || !token || at < 0) return false;
			const response = await fetch(`${api}/reactions.add`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
				body: JSON.stringify({ channel: messageId.slice(0, at), timestamp: messageId.slice(at + 1), name }),
			}).catch(() => undefined);
			const body = (await response?.json().catch(() => ({}))) as { ok?: boolean; error?: string } | undefined;
			return Boolean(body?.ok || body?.error === "already_reacted");
		},
	};

	return {
		sender,
		async notice(accountId: string, externalChat: string, text: string): Promise<void> {
			const sent = await deliver(accountId, externalChat, { text });
			if (!sent.ok) console.warn("slack notice", sent.error);
		},
		async clearChoices(choice: SlackChoice): Promise<void> {
			const url = choice.responseUrl;
			if (!url || !(url.startsWith("https://hooks.slack.com/") || (config.apiUrl && url.startsWith(config.apiUrl))))
				return;
			await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json; charset=utf-8" },
				body: JSON.stringify({ replace_original: true, text: choice.shown.text, blocks: choice.shown.blocks }),
				signal: AbortSignal.timeout(2_000),
			}).catch(() => undefined);
		},
		async download(accountId: string, team: string, url: string): Promise<Uint8Array> {
			if (!url.startsWith("https://files.slack.com/") && !(config.apiUrl && url.startsWith(config.apiUrl)))
				throw new Error("not a Slack file");
			const token = await config.token(accountId, team);
			if (!token) throw new Error("the Slack app is not installed for this workspace");
			const response = await fetch(url, {
				headers: { authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(60_000),
			});
			if (!response.ok) throw new Error(`Slack answered ${response.status}`);
			const page = response.headers.get("content-type")?.startsWith("text/html");
			if (page && response.redirected && new URL(response.url).origin !== new URL(url).origin)
				throw new FileWithheld(
					"Slack sent its sign-in page in place of the file. If the app was installed before it could open files, the owner can choose Reinstall under Slack in HeyGofer, Settings, Chat apps; then the file can be sent again",
				);
			return new Uint8Array(await response.arrayBuffer());
		},
		async fileInfo(accountId: string, team: string, id: string): Promise<SlackFile | undefined> {
			const token = await config.token(accountId, team);
			if (!token) throw new Error("the Slack app is not installed for this workspace");
			const path = `files.info?file=${encodeURIComponent(id)}`;
			const body = (await read(token, path, AbortSignal.timeout(LOOKUP_WAIT_MS))) as { file?: SlackFile } | undefined;
			return body?.file;
		},
		async channelName(
			accountId: string,
			externalChat: string,
			learned: SlackLearned = new Map(),
		): Promise<string | undefined> {
			const [team = "", channel] = externalChat.split(":");
			if (!channel) return undefined;
			return kept(accountId, team, learned, {
				key: `${externalChat}:name`,
				look: async (ask) => (await conversation(externalChat, ask))?.name,
				keepFor: () => SLACK_NAME_TTL_MS,
			});
		},
		async isPublic(accountId: string, externalChat: string, learned: SlackLearned = new Map()): Promise<boolean> {
			const [team = "", channel] = externalChat.split(":");
			if (!channel) return false;
			const isPrivate = await kept(accountId, team, learned, {
				key: `${externalChat}:private`,
				look: async (ask) => (await conversation(externalChat, ask))?.is_private,
				keepFor: () => SLACK_BRIEF_TTL_MS,
			});
			return isPrivate === false;
		},
		async isMember(
			accountId: string,
			externalChat: string,
			user: string,
			learned: SlackLearned = new Map(),
		): Promise<boolean> {
			const [team = "", channel = ""] = externalChat.split(":");
			const look = async (ask: Ask) => {
				let cursor = "";
				for (let page = 0; page < MEMBER_PAGES_MAX; page++) {
					const query = new URLSearchParams({ channel, limit: "1000", ...(cursor ? { cursor } : {}) });
					const answer = await ask(`conversations.members?${query}`);
					if (answer === OUT_OF_TIME) return false;
					const body = answer as { members?: string[]; response_metadata?: { next_cursor?: string } } | undefined;
					if (!body) return undefined;
					if (body.members?.includes(user)) return true;
					cursor = body.response_metadata?.next_cursor ?? "";
					if (!cursor) break;
				}
				return false;
			};
			const member = await kept(accountId, team, learned, {
				key: `${externalChat}:member:${user}`,
				look,
				keepFor: (found) => (found ? SLACK_NAME_TTL_MS : SLACK_BRIEF_TTL_MS),
				pages: true,
			});
			return member ?? false;
		},
		async userName(
			accountId: string,
			team: string,
			user: string,
			learned: SlackLearned = new Map(),
		): Promise<string | undefined> {
			return kept(accountId, team, learned, {
				key: `${team}:user:${user}`,
				look: async (ask) => {
					const body = (await ask(`users.info?user=${encodeURIComponent(user)}`)) as
						{ user?: { real_name?: string; profile?: { display_name?: string } } } | undefined;
					return body?.user?.profile?.display_name || body?.user?.real_name || undefined;
				},
				keepFor: () => SLACK_NAME_TTL_MS,
			});
		},
		async installUrl(accountId: string): Promise<string> {
			if (!config.clientId) throw new Error("Slack is not set up");
			const payload = `${accountId}.${Date.now() + STATE_TTL_MS}.${randomToken(12)}`;
			const url = new URL(`${config.oauthUrl ?? "https://slack.com"}/oauth/v2/authorize`);
			url.searchParams.set("client_id", config.clientId);
			url.searchParams.set("scope", SCOPES);
			url.searchParams.set("redirect_uri", callbackUrl);
			url.searchParams.set("state", `${payload}.${await hmac(config.sessionSecret, `slack:${payload}`)}`);
			return url.href;
		},
		async completeInstall(query: { state?: string; code?: string; signedInAs?: string }): Promise<SlackInstall> {
			if (!query.signedInAs) return { outcome: "signed_out" };
			const parts = (query.state ?? "").split(".");
			if (parts.length !== 4 || !query.code) return { outcome: "failed" };
			const [accountId, expires, nonce, signature] = parts as [string, string, string, string];
			if (
				!(await hmacVerify(config.sessionSecret, `slack:${accountId}.${expires}.${nonce}`, signature)) ||
				Number(expires) < Date.now()
			)
				return { outcome: "expired" };
			if (accountId !== query.signedInAs) return { outcome: "other_account" };
			const response = await fetch(`${api}/oauth.v2.access`, {
				method: "POST",
				signal: AbortSignal.timeout(15_000),
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					client_id: config.clientId ?? "",
					client_secret: config.clientSecret ?? "",
					code: query.code,
					redirect_uri: callbackUrl,
				}),
			}).catch(() => undefined);
			const body = ((await response?.json().catch(() => undefined)) ?? {}) as {
				ok?: boolean;
				access_token?: string;
				scope?: string;
				team?: { id?: string; name?: string };
				authed_user?: { id?: string };
			};
			if (!body.ok || !body.access_token || !body.team?.id) return { outcome: "failed" };
			return {
				outcome: "installed",
				accountId,
				team: body.team.id,
				...(body.team.name ? { teamName: body.team.name } : {}),
				token: body.access_token,
				...(body.scope ? { scope: body.scope } : {}),
				...(body.authed_user?.id ? { ownerUserId: body.authed_user.id } : {}),
			};
		},
	};
}

export type Slack = ReturnType<typeof slack>;

const SECTION_LIMIT = 3_000;

function choiceBlocks(text: string, { card, words }: CardChoices): unknown[] {
	return [
		{ type: "section", text: { type: "mrkdwn", text } },
		{
			type: "actions",
			elements: words.slice(0, 25).map((word, index) => ({
				type: "button",
				action_id: `choice-${index}`,
				text: { type: "plain_text", text: word.slice(0, 75) },
				value: tapData(card, index),
			})),
		},
	];
}

async function upload(
	api: string,
	token: string,
	channel: string,
	file: { name: string; bytes: Uint8Array; title: string },
): Promise<boolean> {
	const headers = { authorization: `Bearer ${token}` };
	const asked = await fetch(`${api}/files.getUploadURLExternal`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ filename: file.name, length: String(file.bytes.length) }),
	});
	const slot = (await asked.json().catch(() => ({}))) as { ok?: boolean; upload_url?: string; file_id?: string };
	if (!slot.ok || !slot.upload_url || !slot.file_id) return false;
	const stored = await fetch(slot.upload_url, {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body: file.bytes as BodyInit,
	});
	if (!stored.ok) return false;
	const shared = await fetch(`${api}/files.completeUploadExternal`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/json; charset=utf-8" },
		body: JSON.stringify({ files: [{ id: slot.file_id, title: file.title.slice(0, 200) }], channel_id: channel }),
	});
	return ((await shared.json().catch(() => ({}))) as { ok?: boolean }).ok === true;
}
