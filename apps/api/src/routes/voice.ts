import { cardsChanged, LiveCallBusy, LiveSessionError, NoVoiceKey } from "@heygofer/adapters";
import { addHostEntry } from "@heygofer/core/threads";
import type { Database } from "@heygofer/ports";
import { type Handlers, HttpError } from "./index.ts";
import { refusal } from "./refusal.ts";

const ownedBot = async (database: Database, accountId: string, botId: string) => {
	const found = await database.account(accountId, (sql) => sql.query("SELECT 1 FROM bots WHERE id = $1", [botId]));
	if (found.rows.length === 0) throw new HttpError(404, "not_found", "There is no such bot.");
};

/** A clip goes up to this size (the speech services' own limit). */
const CLIP_MAX_BYTES = 25 * 1024 * 1024;

const voiceCall = async <T>(work: () => Promise<T>): Promise<T> => {
	try {
		return await work();
	} catch (error) {
		if (error instanceof NoVoiceKey) throw new HttpError(409, "no_voice_key", error.message);
		throw refusal(error, "voice_failed", 502);
	}
};

export const VOICE_HANDLERS: Handlers = {
	voiceStatus: async (deps, principal) => {
		const status = await deps.voice?.status(principal.accountId);
		return status ? { ...status, voices: [...status.voices] } : { hears: false, speaks: false, voices: [] };
	},
	connectSpeechProvider: async (deps, principal, { provider, apiKey }) => {
		if (!deps.voice || !apiKey.trim()) throw new HttpError(400, "invalid", "Paste the API key.");
		await voiceCall(() => deps.voice!.connect(principal.accountId, provider, apiKey));
		return { ok: true };
	},
	disconnectSpeechProvider: async (deps, principal, { provider }) => {
		await deps.voice?.disconnect(principal.accountId, provider);
		return { ok: true };
	},
	transcribeVoice: async (deps, principal, { audio, mime, language }) => {
		if (!deps.voice || !mime.startsWith("audio/")) throw new HttpError(400, "invalid", "Send an audio clip.");
		const bytes = Uint8Array.from(atob(audio), (char) => char.charCodeAt(0));
		if (!bytes.byteLength || bytes.byteLength > CLIP_MAX_BYTES) throw new HttpError(400, "invalid", "A clip goes up to 25 MB.");
		return { text: await voiceCall(() => deps.voice!.transcribe(principal.accountId, bytes, mime, language)) };
	},
	speakText: async (deps, principal, { text, voice, speed, provider }) => {
		if (!deps.voice || !text.trim()) throw new HttpError(400, "invalid", "Nothing to say.");
		const audio = await voiceCall(() => deps.voice!.speak(principal.accountId, text, voice, speed, provider));
		return audio ? { audio: Buffer.from(audio.bytes).toString("base64"), mime: audio.mime } : {};
	},
	startLiveCall: async (deps, principal, { botId, sdp, voice }) => {
		if (!deps.liveCalls) throw new HttpError(404, "not_found", "Live calls are not set up here.");
		await ownedBot(deps.database, principal.accountId, botId);
		try {
			const started = await deps.liveCalls.start({ accountId: principal.accountId, ...(principal.sessionId ? { sessionId: principal.sessionId } : {}), botId, sdp, ...(voice ? { voice } : {}) });
			return { callId: started.call.callId, sdp: started.sdp };
		} catch (error) {
			if (error instanceof LiveCallBusy) throw new HttpError(409, "busy", error.message);
			if (error instanceof LiveSessionError)
				throw new HttpError(error.status, error.status === 409 ? "no_voice_key" : "live_failed", error.message);
			throw error;
		}
	},
	endLiveCall: async (deps, principal, { callId }) => ({
		ended: deps.liveCalls?.end(principal.accountId, callId) !== undefined,
	}),
	recordCall: async (deps, principal, { botId, startedAt, endedAt, turns, approvals, live }) => {
		await ownedBot(deps.database, principal.accountId, botId);
		await deps.database.account(principal.accountId, (sql) =>
			addHostEntry(sql, principal.accountId, botId, {
				kind: "event",
				id: `call-${crypto.randomUUID()}`,
				text: callRecord({ startedAt, endedAt, turns, approvals, live: live === true }),
				createdAt: Math.min(Date.now(), Math.max(endedAt, startedAt)),
			}),
		);
		await cardsChanged(deps.pool, botId);
		return { recorded: true };
	},
};

export function callRecord(call: { startedAt: number; endedAt: number; turns: number; approvals: number; live: boolean }): string {
	const seconds = Math.max(0, Math.round((call.endedAt - call.startedAt) / 1000));
	const length = seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
	const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
	return [
		call.live ? "Live call" : "Voice call",
		length,
		...(call.turns ? [plural(call.turns, "turn")] : []),
		...(call.approvals ? [`${plural(call.approvals, "approval")} by voice`] : []),
	].join(" · ");
}
